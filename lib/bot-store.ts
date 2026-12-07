import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { metadataSchema, sectionSchema, type BotMetadata, type BotSection } from "../contract";

export function createBotStore(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    "CREATE TABLE bots (id TEXT PRIMARY KEY, data TEXT NOT NULL)",
    "CREATE TABLE bot_threads (thread_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id))",
    "CREATE TABLE bot_state (key TEXT PRIMARY KEY, data TEXT NOT NULL)",
    "CREATE TABLE bot_starts (token TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id), created_at INTEGER NOT NULL)",
    "CREATE TABLE bot_project_owners (project_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, assigned_at INTEGER NOT NULL)",
    "CREATE INDEX bot_project_owners_by_bot ON bot_project_owners(bot_id)",
    "ALTER TABLE bot_starts ADD COLUMN project_id TEXT",
    // Threads created while a bot was retired. They are never routed to it by
    // default, even after it is unretired.
    "CREATE TABLE bot_thread_exclusions (thread_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id), recorded_at INTEGER NOT NULL)",
  ]);
  const legacySchema = metadataSchema.omit({ stateReady: true, legacyHomeProjectId: true }).extend({ homePath: z.string(), homeProjectId: z.string().nullable() }).strict();
  const raw = (id: string) => db.prepare("SELECT data FROM bots WHERE id = ?").get(id) as { data: string } | undefined;
  function decode(data: string): BotMetadata {
    const parsed: unknown = JSON.parse(data);
    const current = metadataSchema.safeParse(parsed);
    if (current.success) return current.data;
    const { homePath: _path, homeProjectId, ...legacy } = legacySchema.parse(parsed);
    return { ...legacy, legacyHomeProjectId: homeProjectId, stateReady: false };
  }
  const get = (id: string): BotMetadata | null => {
    const row = raw(id);
    return row ? decode(row.data) : null;
  };
  const list = (): BotMetadata[] => (db.prepare("SELECT data FROM bots").all() as { data: string }[])
    .map((row) => decode(row.data)).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  const save = (bot: BotMetadata) => db.transaction(() => {
    const value = metadataSchema.parse(bot);
    const previous = raw(bot.id);
    if (previous) {
      const legacy = legacySchema.safeParse(JSON.parse(previous.data));
      if (legacy.success) {
        if (!state(`legacy-state:${bot.id}`)) setState(`legacy-state:${bot.id}`, { hostId: legacy.data.hostId, path: legacy.data.homePath, homeProjectId: legacy.data.homeProjectId });
        if (!state(`legacy-record:${bot.id}`)) setState(`legacy-record:${bot.id}`, legacy.data);
      }
    }
    db.prepare("INSERT INTO bots(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data").run(value.id, JSON.stringify(value));
    return value;
  }).immediate();
  const state = <T>(key: string): T | null => {
    const row = db.prepare("SELECT data FROM bot_state WHERE key = ?").get(key) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as T : null;
  };
  const setState = (key: string, value: unknown) => { db.prepare("INSERT INTO bot_state(key,data) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data").run(key, JSON.stringify(value)); };
  const owner = (threadId: string): string | null => (db.prepare("SELECT bot_id FROM bot_threads WHERE thread_id = ?").get(threadId) as { bot_id: string } | undefined)?.bot_id ?? null;
  const bind = (threadId: string, botId: string) => {
    if (!get(botId)) throw new Error("Bot no longer exists");
    const existing = owner(threadId);
    if (existing && existing !== botId) throw new Error("Conversation already belongs to another bot");
    db.prepare("INSERT OR IGNORE INTO bot_threads(thread_id,bot_id) VALUES (?,?)").run(threadId, botId);
  };
  const excluded = (threadId: string) => Boolean(db.prepare("SELECT 1 FROM bot_thread_exclusions WHERE thread_id = ?").get(threadId));
  const exclude = (threadId: string, botId: string) => { db.prepare("INSERT OR IGNORE INTO bot_thread_exclusions(thread_id,bot_id,recorded_at) VALUES (?,?,?)").run(threadId, botId, Date.now()); };
  const ownerQuery = "SELECT p.project_id AS projectId, p.bot_id AS botId, p.assigned_at AS assignedAt FROM bot_project_owners p JOIN bots b ON b.id = p.bot_id WHERE EXISTS (SELECT 1 FROM json_each(b.data, '$.linkedProjectIds') j WHERE j.value = p.project_id)";
  const rawProjectOwner = (projectId: string) => db.prepare("SELECT bot_id AS botId FROM bot_project_owners WHERE project_id = ?").get(projectId) as { botId: string } | undefined;
  const projectOwner = (projectId: string) => db.prepare(`${ownerQuery} AND p.project_id = ?`).get(projectId) as ProjectOwnership | undefined;
  const projectOwners = () => db.prepare(`${ownerQuery} ORDER BY p.project_id`).all() as ProjectOwnership[];
  const ownedProjects = (botId: string) => (db.prepare(`${ownerQuery} AND p.bot_id = ? ORDER BY p.project_id`).all(botId) as ProjectOwnership[]).map((entry) => entry.projectId);
  function saveWithProjects(bot: BotMetadata, desiredOwners?: string[]) {
    return db.transaction(() => {
      const previous = db.prepare("SELECT project_id AS projectId, assigned_at AS assignedAt FROM bot_project_owners WHERE bot_id = ?").all(bot.id) as { projectId: string; assignedAt: number }[];
      const validPrevious = new Set(ownedProjects(bot.id));
      const desired = desiredOwners ?? [...validPrevious].filter((id) => bot.linkedProjectIds.includes(id));
      if (new Set(desired).size !== desired.length || desired.some((id) => !bot.linkedProjectIds.includes(id))) throw new Error("Every owned project must be linked exactly once");
      for (const projectId of desired) {
        const current = rawProjectOwner(projectId);
        if (current && current.botId !== bot.id) throw new Error(`Project already owned by ${get(current.botId)?.name ?? current.botId}. Release that ownership first.`);
      }
      const value = save(bot);
      db.prepare("DELETE FROM bot_project_owners WHERE bot_id = ?").run(bot.id);
      const insert = db.prepare("INSERT INTO bot_project_owners(project_id,bot_id,assigned_at) VALUES (?,?,?)");
      for (const projectId of desired) insert.run(projectId, bot.id, previous.find((entry) => entry.projectId === projectId && validPrevious.has(projectId))?.assignedAt ?? Date.now());
      return value;
    }).immediate();
  }
  return {
    get, list, save, state, setState, owner, bind, excluded, projectOwner, projectOwners, ownedProjects, saveWithProjects,
    changeProjectRole(id: string, projectId: string, action: "join" | "leave" | "own" | "release") {
      return db.transaction(() => {
        const bot = get(id); if (!bot) throw new Error("Bot no longer exists");
        const currentOwner = rawProjectOwner(projectId);
        if (action === "own" && currentOwner && currentOwner.botId !== id) throw new Error(`Project already owned by ${get(currentOwner.botId)?.name ?? currentOwner.botId}. Release that ownership first.`);
        if (action === "release" && currentOwner && currentOwner.botId !== id) throw new Error("Only this project's owner can release ownership");
        const linked = new Set(bot.linkedProjectIds);
        const owned = new Set(ownedProjects(id));
        if (action === "join" || action === "own") linked.add(projectId);
        if (action === "leave") { linked.delete(projectId); owned.delete(projectId); }
        if (action === "own") owned.add(projectId);
        if (action === "release") owned.delete(projectId);
        const releasing = (action === "leave" || action === "release") && currentOwner?.botId === id;
        const changed = releasing || JSON.stringify([...linked]) !== JSON.stringify(bot.linkedProjectIds) || JSON.stringify([...owned].sort()) !== JSON.stringify(ownedProjects(id).sort());
        if (!changed) return { bot, changed: false };
        return { bot: saveWithProjects({ ...bot, linkedProjectIds: [...linked], updatedAt: nextTimestamp(bot.updatedAt) }, [...owned]), changed: true };
      }).immediate();
    },
    mutateWithProjects(id: string, update: (current: BotMetadata) => BotMetadata, desiredOwners?: string[]): BotMetadata {
      return db.transaction(() => {
        const current = get(id); if (!current) throw new Error("Bot no longer exists");
        return saveWithProjects(update(current), desiredOwners);
      }).immediate();
    },
    adoptInherited(threadId: string, botId: string, projectId: string | null, placeFirst = false, appendAfter?: string[]) {
      return db.transaction(() => {
        const existing = owner(threadId);
        if (existing) return { botId: existing, changed: false, joined: false };
        const bot = get(botId); if (!bot) throw new Error("Bot no longer exists");
        const joined = projectId !== null && !bot.linkedProjectIds.includes(projectId);
        if (joined || placeFirst || appendAfter) saveWithProjects({ ...bot,
          linkedProjectIds: joined ? [...bot.linkedProjectIds, projectId!] : bot.linkedProjectIds,
          ...(placeFirst ? { threadOrder: [threadId, ...(bot.threadOrder ?? []).filter(id => id !== threadId)] } : {}),
          ...(appendAfter ? { threadOrder: [...new Set([...(bot.threadOrder ?? []), ...appendAfter].filter(id => id !== threadId)), threadId] } : {}),
          updatedAt: nextTimestamp(bot.updatedAt),
        });
        bind(threadId, botId);
        return { botId, changed: true, joined };
      }).immediate();
    },
    // A fork or child created after its bot retired stays plain, even after an
    // unretire. Older threads still join their bot, so live work keeps its identity.
    inherit(threadId: string, botId: string, projectId: string | null, createdAt: number) {
      return db.transaction(() => {
        const bot = get(botId);
        if (bot?.retiredAt && !owner(threadId) && createdAt >= Date.parse(bot.retiredAt)) { exclude(threadId, botId); return null; }
        return this.adoptInherited(threadId, botId, projectId);
      }).immediate();
    },
    bindProjectDefault(threadId: string, projectId: string, createdAt: number): string | null {
      return db.transaction(() => {
        if (owner(threadId)) return owner(threadId);
        if (excluded(threadId)) return null;
        const project = projectOwner(projectId);
        // Treat the claim's entire millisecond conservatively: a pre-existing
        // pending thread can share its timestamp with the ownership change.
        if (!project || createdAt <= project.assignedAt) return null;
        // A retired owner takes no new conversations. Recording that keeps the
        // thread in Chats even if the owner is unretired before its first turn.
        if (get(project.botId)?.retiredAt) { exclude(threadId, project.botId); return null; }
        bind(threadId, project.botId);
        return project.botId;
      }).immediate();
    },
    databasePath: db.name,
    legacySource(id: string): LegacyBotStateSource | null {
      const stored = state<LegacyBotStateSource>(`legacy-state:${id}`);
      if (stored) return stored;
      const row = raw(id);
      if (!row) return null;
      const legacy = legacySchema.safeParse(JSON.parse(row.data));
      return legacy.success ? { hostId: legacy.data.hostId, path: legacy.data.homePath, homeProjectId: legacy.data.homeProjectId } : null;
    },
    mutate(id: string, update: (current: BotMetadata) => BotMetadata): BotMetadata {
      return db.transaction(() => {
        const current = get(id); if (!current) throw new Error("Bot no longer exists");
        return save(update(current));
      }).immediate();
    },
    require(id: string) { const bot = get(id); if (!bot) throw new Error("Bot no longer exists"); return bot; },
    saveAll(bots: BotMetadata[]) { db.transaction(() => { bots.forEach(save); })(); },
    exclusions(): string[] { return (db.prepare("SELECT thread_id AS threadId FROM bot_thread_exclusions ORDER BY thread_id").all() as { threadId: string }[]).map(row => row.threadId); },
    bindings(): { threadId: string; botId: string }[] { return db.prepare("SELECT thread_id AS threadId, bot_id AS botId FROM bot_threads ORDER BY thread_id").all() as { threadId: string; botId: string }[]; },
    sections(): BotSection[] { return (state<unknown[]>("sections") ?? []).map((value) => sectionSchema.parse(value)).sort((a, b) => a.order - b.order); },
    saveSections(sections: BotSection[]) { setState("sections", sections.map((value) => sectionSchema.parse(value))); },
    stageStart(token: string, botId: string, projectId: string) { db.prepare("INSERT INTO bot_starts(token,bot_id,created_at,project_id) VALUES (?,?,?,?)").run(token, botId, Date.now(), projectId); },
    pendingStartContext(token: string): { botId: string; projectId: string | null } | null { return db.prepare("SELECT bot_id AS botId, project_id AS projectId FROM bot_starts WHERE token = ?").get(token) as { botId: string; projectId: string | null } | undefined ?? null; },
    pendingStart(token: string): string | null { return (db.prepare("SELECT bot_id FROM bot_starts WHERE token = ?").get(token) as { bot_id: string } | undefined)?.bot_id ?? null; },
    finishStart(token: string, threadId: string) { db.transaction(() => { const botId = this.pendingStart(token); if (!botId) throw new Error("Unknown bot conversation start"); bind(threadId, botId); db.prepare("DELETE FROM bot_starts WHERE token = ?").run(token); })(); },
    // Deletes the bot and everything keyed by it. Its conversations stay in BB
    // and fall back to unassigned Chats. Returns how many threads were unbound.
    remove(id: string): number {
      return db.transaction(() => {
        const unbound = db.prepare("DELETE FROM bot_threads WHERE bot_id = ?").run(id).changes;
        db.prepare("DELETE FROM bot_starts WHERE bot_id = ?").run(id);
        db.prepare("DELETE FROM bot_project_owners WHERE bot_id = ?").run(id);
        db.prepare("DELETE FROM bot_thread_exclusions WHERE bot_id = ?").run(id);
        db.prepare("DELETE FROM bot_state WHERE key IN (?, ?, ?)").run(`legacy-state:${id}`, `legacy-record:${id}`, `private-state-warning:${id}`);
        if (db.prepare("DELETE FROM bots WHERE id = ?").run(id).changes !== 1) throw new Error("Bot no longer exists");
        return unbound;
      })();
    },
    // Removes a thread's bot binding so it returns to unassigned Chats. Its
    // children keep their own bindings; the bot's order forgets the thread.
    unbind(threadId: string): string | null {
      return db.transaction(() => {
        const botId = owner(threadId);
        if (!botId) return null;
        db.prepare("DELETE FROM bot_threads WHERE thread_id = ?").run(threadId);
        const bot = get(botId);
        if (bot) save({ ...bot, threadOrder: (bot.threadOrder ?? []).filter((id) => id !== threadId), mainThreadId: bot.mainThreadId === threadId ? null : bot.mainThreadId, updatedAt: nextTimestamp(bot.updatedAt) });
        return botId;
      })();
    },
    cancelStart(token: string) { db.prepare("DELETE FROM bot_starts WHERE token = ?").run(token); },
  };
}
export interface ProjectOwnership { projectId: string; botId: string; assignedAt: number }
export interface LegacyBotStateSource { hostId: string; path: string; homeProjectId: string | null }
export type BotStore = ReturnType<typeof createBotStore>;
export function nextTimestamp(previous: number) { return Math.max(Date.now(), previous + 1); }
export const EMPTY_HASHES: BotMetadata["stateHashes"] = { "SOUL.md": null, "AGENTS.md": null, "MEMORY.md": null, "settings.json": null };
