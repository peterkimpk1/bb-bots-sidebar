import { threadOwnership, type OwnershipThread, type ThreadLineage } from "./lib/thread-ownership";
import { rmSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import type { BbPluginApi, NewThreadRequest, PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { rpcContract, stateReadSchema, stateMutationSchema, stateMutationToolSchema, stateMutationResultSchema, normalizeStateMutation, type BotMetadata, type BotStateMutation, type RetirementResult } from "./contract";
import { createBotStore, EMPTY_HASHES, nextTimestamp } from "./lib/bot-store";
import { applyState, BotStateConflictError, createPrivateBotState, stateContent } from "./lib/private-state";
import { memoryFacts, mutateStateDocument } from "./lib/state-actions";
import { createLegacyImporter } from "./lib/migrate-bots";
import { browseProjectDirectory, createWorkProject } from "./lib/project-creation";
import { registerBotsCli } from "./lib/bots-cli";
import { registerBotMentions } from "./lib/bot-mentions";
import { listBotConversations, listedOwners, liveThreads } from "./lib/bot-conversations";
import { botProjectContext } from "./lib/project-context";
import { handoffStartRequest, type BotStartRequest } from "./lib/handoff";
import { avatarMarkup } from "./lib/avatar-markup";
import { ownedConversationProjectId } from "./lib/worktree-launch";
import { BOT_GUIDANCE, botInstructions } from "./lib/bot-instructions";
import { MEMORY_MAX_CHARS, validateMemory } from "./lib/memory-limit";
import { createDeskService } from "./lib/desk-service";
import { refuseRetired } from "./lib/retirement";
export { rpcContract, avatarSchema } from "./contract";
export type { BotAvatar, BotMetadata, BotSection, ProjectCreateInput } from "./contract";

const CHANGED = "project-bots-changed";
const START_MARKER = /^\[bb-bot-start:([a-f0-9-]{36})\]/;
const sha256 = (content: string) => createHash("sha256").update(content).digest("hex");

export default async function plugin(bb: BbPluginApi) {
  const store = createBotStore(bb);
  const publish = () => bb.realtime.publish(CHANGED, { updatedAt: Date.now() });
  const state = createPrivateBotState(bb, store, publish);
  const importLegacy = createLegacyImporter(bb, store);
  let personalId: string | null = null;
  const locks = new Map<string, Promise<unknown>>();
  function serial<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const run = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(operation);
    locks.set(key, run);
    void run.finally(() => { if (locks.get(key) === run) locks.delete(key); }).catch(() => {});
    return run;
  }
  // Retirement and the new work it refuses (a start with its project join, a
  // desk replacement) hold this per-bot lock end to end, so each finishes
  // before a retirement or sees it before changing anything. Order: lifecycle,
  // then registry, then the bot's own key. Nothing holding those takes it.
  const lifecycle = <T>(botId: string, operation: () => Promise<T>) => serial(`lifecycle:${botId}`, operation);
  async function personalProjectId() {
    if (personalId) return personalId;
    const project = (await bb.sdk.projects.list({ includePersonal: true })).find((project) => project.kind === "personal");
    if (!project) throw new Error("BB's personal project is unavailable");
    personalId = project.id;
    return personalId;
  }
  // Configuration may inspect a fork before its creation handler finishes.
  // Keep reads pure so they cannot preempt the atomic inherited bind + join.
  // BB's synchronous configure hook only supplies links. Keep the timestamps
  // and ancestry of non-root conversations, never their titles or content.
  const observed = new Map<string, ThreadLineage>();
  function observe(row: ThreadLineage) {
    if (row.parentThreadId || row.sourceThreadId) {
      observed.set(row.id, { id: row.id, parentThreadId: row.parentThreadId, sourceThreadId: row.sourceThreadId, createdAt: row.createdAt });
    } else observed.delete(row.id);
  }
  let loadedAncestry = false;
  async function observeLiveThreads() {
    try {
      const rows = await liveThreads(bb, true);
      for (const row of rows) observe(row);
      await listedOwners(bb, store, rows, observe);
      loadedAncestry = true;
    } catch {
      // Direct bindings are available offline. Dispatch supplies authoritative
      // thread data for an inherited conversation if the snapshot is incomplete.
      bb.log.warn("Could not load all conversation ancestry for synchronous configuration.");
    }
  }
  function owner(context: PluginAgentConfigurationContext["thread"]) {
    const row = { ...observed.get(context.id), ...context };
    const result = threadOwnership(context.id, store.owner, id => id === row.id ? row : observed.get(id), store.retirementIntervals());
    return "botId" in result ? result.botId : null;
  }
  async function resolveOwner(threadId: string, rows = new Map<string, OwnershipThread>()): Promise<string | null> {
    for (;;) {
      const result = threadOwnership(threadId, store.owner, id => rows.get(id), store.retirementIntervals());
      if ("botId" in result) return result.botId;
      const row = await bb.sdk.threads.get({ threadId: result.missing });
      rows.set(row.id, row);
      observe(row);
    }
  }
  async function validateLinks(ids: string[]) {
    if (new Set(ids).size !== ids.length) throw new Error("A project can only be linked once");
    const projects = await bb.sdk.projects.list();
    const legacyHomes = new Set(store.list().map((bot) => bot.legacyHomeProjectId));
    for (const id of ids) {
      if (!projects.some((project) => project.id === id && project.kind === "standard") || legacyHomes.has(id)) throw new Error("Link an existing work project, not a legacy bot home");
    }
  }
  function validateSection(id: string | null) {
    if (id !== null && !store.sections().some((section) => section.id === id)) throw new Error("Section no longer exists");
  }
  async function validateConversationProject(bot: BotMetadata, projectId: string) {
    if (projectId !== await personalProjectId() && !bot.linkedProjectIds.includes(projectId)) throw new Error("Choose a projectless conversation or link this project to the bot first");
  }
  function saveBotIdentity({ botId, expectedUpdatedAt, expectedStateHashes, ownedProjectIds, memory, settings, ...fields }: z.infer<typeof rpcContract.bot_update.input>) {
    return serial("registry", () => serial(botId, async () => {
      const bot = await state.prepare(botId);
      if (bot.updatedAt !== expectedUpdatedAt) throw new Error("Bot changed while editing. Reopen the editor or read identity again to avoid overwriting newer changes.");
      if (JSON.stringify(fields.linkedProjectIds) !== JSON.stringify(bot.linkedProjectIds)) await validateLinks(fields.linkedProjectIds);
      if (ownedProjectIds) {
        const existingOwned = new Set(store.ownedProjects(botId));
        await validateLinks(ownedProjectIds.filter((id) => !existingOwned.has(id)));
      }
      if (fields.hostId !== undefined && fields.hostId !== bot.hostId && !(await bb.sdk.hosts.list()).some((host) => host.id === fields.hostId)) throw new Error("Choose an enrolled execution machine");
      validateSection(fields.sectionId);
      const next = store.mutateWithProjects(botId, (current) => {
        if (current.updatedAt !== expectedUpdatedAt) throw new Error("Bot changed while editing. Read the current identity before saving.");
        let next = { ...current, ...fields };
        if (memory !== undefined) next = applyState(next, "MEMORY.md", memory);
        if (settings !== undefined) next = applyState(next, "settings.json", stateContent({ ...next, settings }, "settings.json"));
        for (const file of ["SOUL.md", "MEMORY.md", "settings.json"] as const) {
          if (stateContent(next, file) === stateContent(current, file)) continue;
          if (current.stateHashes[file] !== expectedStateHashes[file]) throw new BotStateConflictError(`${file} changed while editing. Read the current state before saving.`);
        }
        return {
          ...next,
          stateHashes: {
            ...current.stateHashes,
            "SOUL.md": sha256(next.soul),
            ...(memory !== undefined ? { "MEMORY.md": sha256(next.memory) } : {}),
            ...(settings !== undefined ? { "settings.json": sha256(stateContent(next, "settings.json")) } : {}),
          },
          updatedAt: nextTimestamp(current.updatedAt),
        };
      }, ownedProjectIds);
      await state.mirror(next); publish(); return next;
    }));
  }
  async function updateProjectRole(botId: string, action: "join" | "leave" | "own" | "release", projectId: string) {
    return serial("registry", () => serial(botId, async () => {
      store.require(botId);
      if (action === "join" || action === "own") await validateLinks([projectId]);
      const result = store.changeProjectRole(botId, projectId, action);
      if (result.changed) { await state.mirror(result.bot); publish(); }
      return result;
    }));
  }
  type RoutingThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
  async function routeNewThread(thread: RoutingThread, atCreation: boolean) {
    observe(thread);
    const existing = store.owner(thread.id);
    if (existing) return existing;
    // Our creation request carries a durable explicit choice. A fire-and-forget
    // creation event must not let the project default claim it before dispatch.
    if (atCreation && thread.originPluginId === bb.pluginId) return null;
    const ancestry = new Map<string, OwnershipThread>([[thread.id, thread]]);
    const inherited = thread.parentThreadId || thread.sourceThreadId ? await resolveOwner(thread.id, ancestry) : null;
    if (inherited) {
      let projectToJoin: string | null = null;
      if (atCreation || thread.status === "pending") {
        const projects = await bb.sdk.projects.list();
        const legacyHome = store.list().some((bot) => bot.legacyHomeProjectId === thread.projectId);
        if (!legacyHome && projects.some((project) => project.id === thread.projectId && project.kind === "standard")) projectToJoin = thread.projectId;
      }
      // Project discovery can yield to another binding or lifecycle transition.
      // Resolve the collected path again synchronously at the bind + join.
      const current = threadOwnership(thread.id, store.owner, id => ancestry.get(id), store.retirementIntervals());
      if (!("botId" in current) || !current.botId) return null;
      const adopted = store.adoptInherited(thread.id, current.botId, projectToJoin);
      if (adopted.joined) await state.mirror(store.require(adopted.botId));
      if (adopted.changed) publish();
      return adopted.botId;
    }
    if (thread.originPluginId === bb.pluginId || (!atCreation && thread.status !== "pending")) return null;
    // Only a conversation the user starts defaults to the project's owner. A
    // child or fork of unassigned work stays with that work, so an agent
    // fanning out under a non-bot thread never hands its workers to the owner.
    if (thread.parentThreadId || thread.sourceThreadId) return null;
    const assigned = store.bindProjectDefault(thread.id, thread.projectId, thread.createdAt);
    if (assigned) publish();
    return assigned;
  }

  type StateResult = z.infer<typeof stateMutationResultSchema>;
  type StateView = Omit<StateResult, "changed">;
  function identityView(bot: BotMetadata): StateView {
    return { botId: bot.id, target: "identity", revision: bot.updatedAt, state: { name: bot.name, role: bot.role, soul: bot.soul } };
  }
  async function projectView(bot: BotMetadata, currentProjectId?: string): Promise<StateView> {
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    const legacyHomes = new Set(store.list().map((entry) => entry.legacyHomeProjectId));
    const ownership = (id: string) => { const entry = store.projectOwner(id); return { ownerBotId: entry?.botId ?? null, ownerName: entry ? store.require(entry.botId).name : null }; };
    const available = projects.filter((project) => project.kind === "standard" && !legacyHomes.has(project.id)).map((project) => ({ id: project.id, name: project.name, ...ownership(project.id) }));
    const current = projects.find((project) => project.id === currentProjectId);
    return { botId: bot.id, target: "project", revision: bot.updatedAt, state: { ...(currentProjectId ? { currentProject: current ? botProjectContext(bot, current, store) : null } : {}), linked: bot.linkedProjectIds.map((id) => ({ id, name: projects.find((project) => project.id === id)?.name ?? "Unavailable project", role: store.projectOwner(id)?.botId === bot.id ? "owner" : "member", ...ownership(id) })), available: available.slice(0, 200), availableCount: available.length } };
  }
  function documentView(bot: BotMetadata, target: "memory" | "settings", document: { content: string; sha256: string }): StateView {
    return { botId: bot.id, target, revision: bot.updatedAt, state: target === "memory" ? { ...document, facts: memoryFacts(document.content), characters: document.content.length, maxCharacters: MEMORY_MAX_CHARS } : { sha256: document.sha256, values: JSON.parse(document.content) } };
  }
  async function readBotState(botId: string, input: z.infer<typeof stateReadSchema>, currentProjectId?: string) {
    return serial(botId, async () => {
      if (input.target === "project") return projectView(store.require(botId), currentProjectId);
      const bot = await state.prepare(botId);
      if (input.target === "identity") return identityView(bot);
      return documentView(bot, input.target, await state.read(bot, input.target === "memory" ? "MEMORY.md" : "settings.json"));
    });
  }
  async function applyBotState(botId: string, change: BotStateMutation): Promise<StateResult> {
    if (change.target === "identity") {
      const bot = await serial(botId, () => state.prepare(botId));
      if (bot.updatedAt !== change.expectedRevision) throw new Error("Identity changed. Read identity again and merge your update.");
      const fields = { name: change.name ?? bot.name, role: change.role ?? bot.role, soul: change.soul ?? bot.soul };
      if (Object.entries(fields).every(([key, value]) => bot[key as keyof typeof fields] === value)) return { ...identityView(bot), changed: false };
      const next = await saveBotIdentity({ ...fields, botId, avatar: bot.avatar, sectionId: bot.sectionId, linkedProjectIds: bot.linkedProjectIds, expectedUpdatedAt: change.expectedRevision, expectedStateHashes: bot.stateHashes });
      return { ...identityView(next), changed: true };
    }
    if (change.target === "project") {
      const result = await updateProjectRole(botId, change.action, change.projectId);
      return { ...await projectView(result.bot), changed: result.changed };
    }
    return serial(botId, async () => {
      await state.prepare(botId);
      const file = change.target === "memory" ? "MEMORY.md" : "settings.json";
      if (change.target === "memory" && change.action === "overwrite") {
        // Whole-document replacements must never retry against a newer hash.
        const current = await state.read(store.require(botId), "MEMORY.md");
        validateMemory(change.content);
        if (current.sha256 !== change.expectedSha256) throw new BotStateConflictError('Memory changed. Read it again with bot_read_state({"target":"memory"}), condense the latest content, then overwrite using its sha256.');
        if (change.content === current.content) return { ...documentView(store.require(botId), "memory", current), changed: false };
        const written = await state.update(botId, "MEMORY.md", change.content, change.expectedSha256);
        return { ...documentView(store.require(botId), "memory", written), changed: true };
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const bot = store.require(botId);
        const current = await state.read(bot, file);
        const content = mutateStateDocument(current.content, change);
        if (change.target === "memory") validateMemory(content);
        if (content === current.content) return { ...documentView(bot, change.target, current), changed: false };
        try {
          const written = await state.update(botId, file, content, current.sha256);
          return { ...documentView(store.require(botId), change.target, written), changed: true };
        } catch (error) {
          if (!(error instanceof BotStateConflictError) || attempt === 2) throw error;
        }
      }
      throw new Error("State changed too often; read it again and retry");
    });
  }
  type StartOptions = {
    main: "set" | "if-missing" | "keep";
    parentThreadId?: string; title?: string;
    // Pin the current visible order and place the new conversation last.
    appendAfter?: string[];
  };
  // The staged bb-bot-start token binds the thread in message.dispatch, before
  // first-turn agent configuration. This wins over parent/fork inheritance, so a
  // child spawned under another bot's conversation is never captured by it.
  function startBotConversation(botId: string, request: BotStartRequest, options: StartOptions) {
    return lifecycle(botId, () => startWithinLifecycle(botId, request, options));
  }
  // Callers hold the bot's lifecycle lock. Checked before the join, so a
  // refused start leaves membership alone.
  async function startWithinLifecycle(botId: string, request: BotStartRequest, options: StartOptions) {
    refuseRetired(store.require(botId));
    if (request.projectId !== await personalProjectId()) await updateProjectRole(botId, "join", request.projectId);
    return serial(botId, async () => {
      const bot = await state.prepare(botId);
      await validateConversationProject(bot, request.projectId);
      const token = randomUUID(); store.stageStart(token, botId, request.projectId);
      const thread = await bb.sdk.threads.spawn({
        ...request,
        parentNotifications: "stuck",
        ...(options.parentThreadId ? { parentThreadId: options.parentThreadId } : {}),
        ...(options.title ? { title: options.title } : {}),
        input: [...request.input, { type: "text", text: `[bb-bot-start:${token}]\nThis conversation belongs to bot ${bot.name}. Its identity and memory are embedded and managed by bot_read_state / bot_update_state, not files in the working directory.`, mentions: [], visibility: "agent-only" }],
      });
      store.bind(thread.id, botId); store.cancelStart(token);
      if (options.main === "set" || (options.main === "if-missing" && !store.require(botId).mainThreadId)) { const latest = store.require(botId); store.save({ ...latest, mainThreadId: thread.id, updatedAt: nextTimestamp(latest.updatedAt) }); }
      const appendAfter = options.appendAfter;
      if (appendAfter) store.mutate(botId, (latest) => ({ ...latest, threadOrder: [...new Set([...(latest.threadOrder ?? []), ...appendAfter].filter(id => id !== thread.id)), thread.id], updatedAt: nextTimestamp(latest.updatedAt) }));
      publish(); return { threadId: thread.id, projectId: thread.projectId };
    });
  }
  // CLI handoff: a new conversation for the target bot, nested under the sender.
  async function spawnHandoff(bot: BotMetadata, { input, parentThreadId, title }: { input: NewThreadRequest["input"]; parentThreadId: string; title?: string }) {
    const prepared = await serial(bot.id, () => state.prepare(bot.id));
    const personal = await personalProjectId();
    const { rows, roots } = await listBotConversations(bb, store, prepared);
    const legacyHomes = new Set(store.list().map((entry) => entry.legacyHomeProjectId));
    const projects = (await bb.sdk.projects.list()).filter((project) => project.kind === "standard" && !legacyHomes.has(project.id));
    const owned = ownedConversationProjectId({ bot: prepared, projects, owners: store.projectOwners(), personalProjectId: personal, main: roots[0] ?? null });
    // BB only nests a child in its parent's project. A sender in a work project
    // keeps the handoff there (the recipient joins it). A personal sender can only
    // nest a personal handoff; work for the recipient's own project starts unnested.
    const sender = await bb.sdk.threads.get({ threadId: parentThreadId });
    const senderWork = projects.some((project) => project.id === sender.projectId) ? sender.projectId : null;
    const projectId = senderWork ?? owned;
    const nested = (projectId ?? personal) === sender.projectId;
    // Handoffs never displace the bot's first conversation (its click target and
    // default message destination); they are appended after existing rows.
    const created = await startBotConversation(bot.id, handoffStartRequest(prepared, projectId, personal, input), { main: "keep", ...(nested ? { parentThreadId } : {}), title, appendAfter: rows.map((row) => row.id) });
    return { ...created, nested };
  }
  // Retiring keeps the bot listed with its bindings and main pointer; it only
  // refuses new work. Repeating either direction changes nothing.
  function setRetired(botId: string, retired: boolean): Promise<RetirementResult> {
    return lifecycle(botId, () => serial(botId, async () => {
      if (retired && !store.require(botId).retiredAt) await observeLiveThreads();
      const { bot, changed } = store.transitionRetirement(botId, retired);
      if (changed) { await state.mirror(bot); publish(); }
      return { botId, name: bot.name, retiredAt: bot.retiredAt ?? null, changed };
    }));
  }
  const desks = createDeskService({
    bb, store, personalProjectId, publish,
    prepare: (botId) => serial(botId, () => state.prepare(botId)),
    exclusive: lifecycle,
    start: (botId, request, title) => startWithinLifecycle(botId, request, { main: "set", title }),
    async changeSettings(botId, values, keys) {
      if (Object.keys(values).length) await applyBotState(botId, { target: "settings", action: "set", values });
      if (keys.length) await applyBotState(botId, { target: "settings", action: "unset", keys });
    },
  });
  bb.agents.configure((ctx) => {
    const botId = owner(ctx.thread);
    const bot = botId ? store.get(botId) : null;
    return bot ? { tools: ["bot_read_state", "bot_update_state"], skills: ["bots-sidebar"], instructions: botInstructions(bot, botProjectContext(bot, ctx.project, store)) } : { tools: [], skills: [] };
  });
  bb.agents.registerTool({
    name: "bot_read_state", description: "Read this bot's embedded identity and revision, memory facts, settings, or linked/available projects. Supply only target: identity, memory, settings, or project. State is managed privately by BB and is independent of the current machine or working directory.",
    instructions: BOT_GUIDANCE,
    parameters: stateReadSchema,
    execute: async (input, ctx) => {
      const botId = await resolveOwner(ctx.threadId);
      if (!botId) throw new Error("This conversation is not assigned to a bot");
      return JSON.stringify(await readBotState(botId, input, ctx.projectId));
    },
  });
  bb.agents.registerTool({
    name: "bot_update_state", description: "The durable-write gateway for this bot's private state. Always supply target and action. identity/set updates name, role or SOUL using expectedRevision from bot_read_state. memory/append or forget uses one exact single-line fact. Memory is limited to 3000 characters; if full, read memory, condense it, then use memory/overwrite with content and expectedSha256 from that read. Stale replacements fail; read and merge again. settings/set merges selected values; settings/unset removes selected keys. project/join adds membership; leave removes membership and releases ownership. project/own claims an unowned project and joins it; release keeps membership. One owner receives new project threads by default; explicit bot choices win. Existing conversations never move. Scope is always the current bot. State is stored by BB, not in the working directory; do not create state files in projects.",
    parameters: stateMutationToolSchema,
    execute: async (change, ctx) => {
      const botId = await resolveOwner(ctx.threadId);
      if (!botId) throw new Error("This conversation is not assigned to a bot");
      return JSON.stringify(await applyBotState(botId, stateMutationSchema.parse(normalizeStateMutation(change))));
    },
  });
  // Retirement never refuses native dispatch, desk included: children's
  // reports and wakes must keep arriving. The plugin's own paths refuse new work.
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    for (const block of ctx.input.blocks) {
      if (block.type !== "text" || block.visibility !== "agent-only") continue;
      const token = block.text.match(START_MARKER)?.[1];
      if (!token || ctx.thread.originPluginId !== bb.pluginId) continue;
      const start = store.pendingStartContext(token);
      if (!start) continue;
      if (start.projectId === null) await validateConversationProject(store.require(start.botId), ctx.thread.projectId);
      else if (start.projectId !== ctx.thread.projectId) throw new Error("Bot conversation start belongs to a different project");
      store.finishStart(token, ctx.thread.id); publish(); return { action: "proceed" };
    }
    await routeNewThread(ctx.thread, false);
    return { action: "proceed" };
  });
  bb.events.on("thread.created", async ({ thread }) => { await routeNewThread(thread, true); });

  bb.events.on("experimental_thread.parentChanged", ({ thread }) => { observe(thread); publish(); });
  bb.events.on("thread.deleted", ({ thread }) => { observed.delete(thread.id); });
  if (store.list().length) await observeLiveThreads();

  registerBotsCli(bb, store, resolveOwner, spawnHandoff, desks, setRetired, lifecycle);
  registerBotMentions(bb, store);

  bb.rpc.register(rpcContract, {
    project_browse: ({ hostId, path }) => browseProjectDirectory(bb, { hostId, path }),
    project_create: (input) => serial("project-create", () => serial(`project-create:${input.requestId}`, () => createWorkProject(bb, store, input))),
    bots_list: async () => {
      const warnings = await importLegacy();
      if (!loadedAncestry && store.list().length) await observeLiveThreads();
      await Promise.all(store.list().map((bot) => serial(bot.id, () => state.prepare(bot.id))));
      const [hosts, projects] = await Promise.all([bb.sdk.hosts.list(), bb.sdk.projects.list({ includePersonal: true })]);
      const personal = projects.find((project) => project.kind === "personal");
      if (!personal) throw new Error("BB's personal project is unavailable");
      personalId = personal.id;
      const bots = store.list();
      const legacyHomes = new Set(bots.map((bot) => bot.legacyHomeProjectId));
      const threadBindings = store.bindings();
      const direct = new Map(threadBindings.map(row => [row.threadId, row.botId]));
      const retirementIntervals = store.retirementIntervals();
      // Supply only inherited bot ancestry. Sidebars may omit sourceThreadId
      // or unload an intermediate parent. These rows are never direct bindings.
      const threadLineage = [...observed.values()].filter(row => {
        if (direct.has(row.id)) return false;
        const result = threadOwnership(row.id, id => direct.get(id), id => observed.get(id), retirementIntervals);
        return "botId" in result && result.botId !== null;
      });
      return { bots: bots.map((bot) => ({ ...bot, retiredAt: bot.retiredAt ?? null })), projectOwners: store.projectOwners().map(({ projectId, botId }) => ({ projectId, botId })), warnings: [...warnings, ...state.warnings()], personalProjectId: personalId, threadBindings, retirementIntervals, threadLineage, sections: store.sections(), hosts: hosts.map((host) => ({ id: host.id, name: host.name, connected: host.status === "connected" })), projects: projects.filter((project) => project.kind === "standard" && !legacyHomes.has(project.id)).map((project) => ({ id: project.id, name: project.name })) };
    },
    bot_create: ({ name, role, hostId, avatar, sectionId, linkedProjectIds, ownedProjectIds, soul, memory, settings, launchPreset }) => serial("registry", async () => {
      await importLegacy(); await validateLinks(linkedProjectIds); if (ownedProjectIds) await validateLinks(ownedProjectIds); validateSection(sectionId);
      if (!(await bb.sdk.hosts.list()).some((host) => host.id === hostId)) throw new Error("Choose an enrolled execution machine");
      const id = `bot_${randomUUID().replaceAll("-", "")}`;
      let created: BotMetadata = { id, name, role, hostId, stateReady: true, legacyHomeProjectId: null, avatar, sectionId, linkedProjectIds, soul, agents: "", memory: "", settings: {}, stateHashes: { ...EMPTY_HASHES }, order: store.list().length, mainThreadId: null, hiddenUntilActivity: false, hiddenAt: null, updatedAt: Date.now(), legacyProjectId: null };
      if (memory !== undefined) created = applyState(created, "MEMORY.md", memory);
      if (launchPreset !== undefined) created.launchPreset = launchPreset;
      if (settings !== undefined) created = applyState(created, "settings.json", stateContent({ ...created, settings }, "settings.json"));
      store.saveWithProjects(created, ownedProjectIds);
      const ready = await state.prepare(id); publish(); return ready;
    }),
    bot_prepare: ({ botId }) => serial(botId, () => state.prepare(botId)),
    bot_update: saveBotIdentity,
    bots_reorder: ({ bots: placements }) => serial("registry", async () => {
      const bots = store.list();
      if (placements.length !== bots.length || new Set(placements.map((entry) => entry.botId)).size !== bots.length) throw new Error("Reordering must include every bot exactly once");
      store.saveAll(placements.map(({ botId, sectionId }, order) => { validateSection(sectionId); const bot = store.require(botId); return { ...bot, sectionId, order, updatedAt: nextTimestamp(bot.updatedAt) }; }));
      publish(); return { ok: true } as const;
    }),
    section_create: ({ name }) => serial("registry", async () => { const saved = store.sections(); const section = { id: randomUUID(), name, order: saved.length }; store.saveSections([...saved, section]); publish(); return section; }),
    section_update: ({ sectionId, name }) => serial("registry", async () => {
      const saved = store.sections(); const section = saved.find((section) => section.id === sectionId);
      if (!section) throw new Error("Section no longer exists");
      const next = { ...section, name }; store.saveSections(saved.map((entry) => entry.id === sectionId ? next : entry)); publish(); return next;
    }),
    bot_avatar_markup: async ({ size }) => ({ avatars: store.list().map((bot) => ({ botId: bot.id, ...avatarMarkup(bot, size) })) }),
    bot_delete: ({ botId, confirmName }) => serial(botId, async () => {
      const bot = store.require(botId);
      if (bot.name !== confirmName) throw new Error("confirmName must match the bot's exact name");
      const directory = state.directory(botId);
      const unboundThreads = store.remove(botId);
      // The private export is derived from the database; removing it after the
      // committed delete can only leave a stale folder, never orphaned state.
      rmSync(directory, { recursive: true, force: true });
      publish(); return { ok: true as const, unboundThreads };
    }),
    section_delete: ({ sectionId }) => serial("registry", async () => {
      validateSection(sectionId);
      store.saveAll(store.list().filter((bot) => bot.sectionId === sectionId).map((bot) => ({ ...bot, sectionId: null, updatedAt: nextTimestamp(bot.updatedAt) })));
      store.saveSections(store.sections().filter((section) => section.id !== sectionId)); publish(); return { ok: true } as const;
    }),
    visibility_set: ({ botId, hiddenUntilActivity }) => serial(botId, async () => {
      const bot = store.require(botId); const next = store.save({ ...bot, hiddenUntilActivity, hiddenAt: hiddenUntilActivity ? Date.now() : null, updatedAt: nextTimestamp(bot.updatedAt) }); publish(); return next;
    }),
    retirement_set: ({ botId, retired }) => setRetired(botId, retired),
    main_set: ({ botId, threadId }) => serial(botId, async () => {
      // Moving a retired bot's desk would refuse messages into a live conversation.
      refuseRetired(store.require(botId));
      if (await resolveOwner(threadId) !== botId) throw new Error("Conversation does not belong to this bot");
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.archivedAt !== null) throw new Error("Restore this conversation before making it main");
      const next = store.setMain(botId, threadId); publish(); return next;
    }),
    conversation_create: async ({ botId, request, makeMain }) => ({ threadId: (await startBotConversation(botId, request, { main: makeMain ? "set" : "if-missing" })).threadId }),
    conversation_fork: async ({ botId, sourceThreadId, request }) => serial(botId, async () => {
      const bot = await state.prepare(botId);
      refuseRetired(bot);
      const source = await bb.sdk.threads.get({ threadId: sourceThreadId });
      if (source.archivedAt !== null || source.deletedAt !== null) throw new Error("The source conversation is archived or deleted.");
      if (await resolveOwner(sourceThreadId) !== botId) throw new Error("The source conversation does not belong to this bot.");
      if (request.environment.type !== "reuse" || !source.environmentId) throw new Error("Forks must reuse the source conversation’s environment.");
      if (request.environment.environmentId !== source.environmentId) throw new Error("The fork environment must match the source conversation.");
      if (request.projectId !== source.projectId) throw new Error("Forks must stay in the source project.");
      const thread = await bb.sdk.threads.fork({ sourceThreadId, environment: request.environment, input: request.input, permissionMode: request.permissionMode });
      store.bind(thread.id, bot.id);
      publish();
      return { threadId: thread.id };
    }),
    conversation_reorder: ({ botId, threadId, targetThreadId, position }) => serial(botId, async () => {
      const { rows } = await listBotConversations(bb, store, store.require(botId));
      const source = rows.find(row => row.id === threadId);
      const target = rows.find(row => row.id === targetThreadId);
      if (!source || !target) throw new Error("Both conversations must be visible and belong to this bot. Refresh and try again.");
      const ids = new Set(rows.map(row => row.id));
      const parent = (row: typeof source) => row.parentThreadId && ids.has(row.parentThreadId) ? row.parentThreadId : null;
      if (parent(source) !== parent(target)) throw new Error("Reorder conversations within the same branch.");
      if (threadId !== targetThreadId) {
        const order = rows.map(row => row.id).filter(id => id !== threadId);
        order.splice(order.indexOf(targetThreadId) + Number(position === "after"), 0, threadId);
        store.mutate(botId, bot => ({ ...bot, threadOrder: order, updatedAt: nextTimestamp(bot.updatedAt) }));
        publish();
      }
      return { ok: true } as const;
    }),
    conversation_nest: ({ threadId, parentThreadId }) => serial("registry", async () => {
      if (threadId === parentThreadId) throw new Error("A conversation cannot be nested under itself.");
      const thread = await bb.sdk.threads.get({ threadId });
      const parent = await bb.sdk.threads.get({ threadId: parentThreadId });
      if (thread.archivedAt !== null || thread.deletedAt !== null || parent.archivedAt !== null || parent.deletedAt !== null) throw new Error("Archived conversations cannot be nested.");
      const seen = new Set<string>([threadId]);
      let current: string | null = parent.parentThreadId;
      while (current) {
        if (seen.has(current)) throw new Error("That nesting would create a cycle.");
        seen.add(current);
        const ancestor = await bb.sdk.threads.get({ threadId: current });
        current = ancestor.parentThreadId;
      }
      const before = await resolveOwner(threadId, new Map([[threadId, thread]]));
      const after = await resolveOwner(threadId, new Map([[threadId, { ...thread, parentThreadId }]]));
      const move = async () => {
        if (before !== after) {
          if (before) refuseRetired(store.require(before));
          if (after) refuseRetired(store.require(after));
        }
        observe(await bb.sdk.threads.update({ threadId, parentThreadId }));
        publish();
        return { ok: true } as const;
      };
      // The registry serializes parent changes and assignments. Also hold the
      // affected bot keys across BB's update so retirement cannot pass it.
      if (before === after) return move();
      if (before && after) return serial(before, () => serial(after, move));
      const affected = before ?? after;
      return affected ? serial(affected, move) : move();
    }),
    conversation_unassign: ({ threadId }) => serial("registry", async () => {
      // A retired bot keeps its desk pointer for bots_list readers.
      const current = store.owner(threadId);
      const owner = current ? store.get(current) : null;
      if (owner?.retiredAt && owner.mainThreadId === threadId) refuseRetired(owner);
      const botId = store.unbind(threadId); if (botId) publish(); return { ok: true as const, botId };
    }),
    conversation_assign: ({ botId, threadId, placeFirst }) => serial("registry", () => serial(botId, async () => {
      const bot = store.require(botId); refuseRetired(bot);
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.archivedAt || thread.deletedAt) throw new Error("Restore this conversation before assigning it.");
      const existing = await resolveOwner(threadId);
      if (existing && existing !== botId) throw new Error("Conversation already belongs to another bot");
      if (store.owner(threadId) === botId) {
        // Dropping a bot's own conversation on it with placeFirst moves it to the top.
        if (placeFirst) { store.mutate(botId, (latest) => ({ ...latest, threadOrder: [threadId, ...(latest.threadOrder ?? []).filter((id) => id !== threadId)], updatedAt: nextTimestamp(latest.updatedAt) })); publish(); }
        return { ok: true } as const;
      }
      const needsLink = thread.projectId !== await personalProjectId() && thread.projectId !== bot.legacyHomeProjectId && !bot.linkedProjectIds.includes(thread.projectId);
      if (needsLink) await validateLinks([thread.projectId]);
      // Membership and the new association commit together; a competing binding
      // must win without leaving an unwanted membership behind.
      // Explicit false is an outside drop at the end; omitted preserves dialog ordering.
      const appendAfter = placeFirst === false
        ? (await listBotConversations(bb, store, store.require(botId))).rows.map(row => row.id) : undefined;
      const assigned = store.adoptInherited(threadId, botId, needsLink ? thread.projectId : null, placeFirst, appendAfter);
      if (assigned.botId !== botId) throw new Error("Conversation already belongs to another bot");
      if (assigned.joined) await state.mirror(store.require(botId));
      if (assigned.changed) publish();
      return { ok: true } as const;
    })),
    state_read: ({ botId, file }) => serial(botId, async () => state.read(await state.prepare(botId), file)),
    state_update: ({ botId, file, content, expectedSha256 }) => serial(botId, async () => { await state.prepare(botId); return state.update(botId, file, content, expectedSha256); }),
    state_apply: ({ botId, change }) => applyBotState(botId, change),
    desk_replace: (input) => serial("desk-replace", async () => ({ results: await desks.replace(input) })),
    desk_status: async () => ({ bots: await desks.status() }),
  });
}
