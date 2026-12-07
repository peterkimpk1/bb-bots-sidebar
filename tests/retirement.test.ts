import { afterEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { BotMetadata, RetirementResult } from "../contract";
import { frameBotMessage } from "../lib/bots-cli";
import { backend, PERSONAL_ID, project, request } from "./backend-fixture";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

type Listed = { bots: (BotMetadata & { retiredAt: string | null })[]; threadBindings: { threadId: string; botId: string }[] };
const SOL = { providerId: "codex", model: "gpt-6.1-sol", reasoningLevel: "high" };

// Atlas is the bot that retires: a desk with a live child, both bound to it.
// Beryl stays active and sends from its own desk.
async function setup() {
  const host = await backend([project(), project("other")]); hosts.push(host);
  const atlas = await host.create("Atlas"), beryl = await host.create("Beryl");
  for (const bot of [atlas, beryl]) {
    const desk = `${bot.name}-desk`;
    host.threads.set(desk, makeThreadResponse({ id: desk, projectId: "project", createdAt: 1 }));
    host.store.bind(desk, bot.id);
    host.store.save({ ...host.store.require(bot.id), mainThreadId: desk, threadOrder: [desk] });
  }
  host.threads.set("Atlas-child", makeThreadResponse({ id: "Atlas-child", projectId: "project", parentThreadId: "Atlas-desk", createdAt: 2 }));
  const send = vi.fn(async () => ({ ok: true as const, delivery: "sent" as const }));
  host.harness.inspection.sdk.stub("threads.send", send);
  host.harness.inspection.sdk.stub("plugins.callRpc", async () => { throw new Error("automations unavailable in this test"); });
  host.harness.inspection.sdk.stub("threads.context", async () => ({ usage: { usedTokens: 1234, estimated: false, modelContextWindow: 200000 } }));
  host.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async () => ({ model: "running-model", reasoningLevel: "high", serviceTier: "default", permissionMode: "auto", source: "client/turn/requested" }));
  // Resolve the harness on each call: host.reload() replaces it.
  const call = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input);
  const run = (...args: Parameters<typeof host.harness.behavior.runCli>) => host.harness.behavior.runCli(...args);
  const retire = async (botId: string, retired = true) => await call("retirement_set", { botId, retired }) as RetirementResult;
  const list = async () => await call("bots_list", null) as Listed;
  return { host, atlas: host.store.require(atlas.id), beryl: host.store.require(beryl.id), send, call, run, retire, list };
}
const refusal = (bot: { id: string; name: string }, retiredAt: string) => new RegExp(`${bot.name} \\(${bot.id}\\) retired on ${retiredAt.slice(0, 10)}`);

describe("retired state", () => {
  it("keeps a retired bot in bots_list with retiredAt, its main thread and its bindings", async () => {
    const { atlas, beryl, retire, list } = await setup();
    const before = await list();
    const result = await retire(atlas.id);
    expect(result).toMatchObject({ botId: atlas.id, name: "Atlas", changed: true });
    expect(Date.parse(result.retiredAt!)).not.toBeNaN();
    const after = await list();
    expect(after.bots.map((bot) => [bot.id, bot.retiredAt])).toEqual([[atlas.id, result.retiredAt], [beryl.id, null]]);
    expect(after.bots[0]).toMatchObject({ mainThreadId: "Atlas-desk", threadOrder: ["Atlas-desk"] });
    expect(after.threadBindings).toEqual(before.threadBindings);
    expect(after.threadBindings).toContainEqual({ threadId: "Atlas-desk", botId: atlas.id });
  });

  it("retires idempotently, keeps the first date, survives a reload, and unretires", async () => {
    const { host, atlas, retire, list, run } = await setup();
    const first = await retire(atlas.id);
    const before = host.store.require(atlas.id);
    expect(await retire(atlas.id)).toEqual({ ...first, changed: false });
    expect(host.store.require(atlas.id)).toEqual(before);
    await host.reload();
    expect(host.store.require(atlas.id).retiredAt).toBe(first.retiredAt);
    expect(JSON.parse((await run(["retire", "Atlas", "--json"])).stdout!)).toEqual({ ...first, changed: false });

    expect(await retire(atlas.id, false)).toEqual({ botId: atlas.id, name: "Atlas", retiredAt: null, changed: true });
    // Unretiring removes the field, so the record matches one written before retirement existed.
    expect(host.store.require(atlas.id)).not.toHaveProperty("retiredAt");
    expect((await list()).bots[0]!.retiredAt).toBeNull();
    expect(await retire(atlas.id, false)).toMatchObject({ retiredAt: null, changed: false });
  });

  it("reads an old record without the field as not retired", async () => {
    const { host, atlas, list, run } = await setup();
    const { retiredAt: _absent, ...old } = host.store.require(atlas.id);
    host.seedLegacy(old);
    const raw = host.bb.storage.database().prepare("SELECT data FROM bots WHERE id = ?").get(atlas.id) as { data: string };
    expect(JSON.parse(raw.data)).not.toHaveProperty("retiredAt");
    expect((await run(["message", atlas.id, "Still active"])).exitCode).toBe(0);
    await host.reload();
    expect((await list()).bots.find((bot) => bot.id === atlas.id)!.retiredAt).toBeNull();
    expect(JSON.parse((await run(["list", "--json"])).stdout!).bots[0].retiredAt).toBeNull();
  });

  it("keeps reads working: listing, desk status, state, avatars, and edits that keep the retired state", async () => {
    const { host, atlas, retire, call, run } = await setup();
    const { retiredAt } = await retire(atlas.id);
    const listed = JSON.parse((await run(["list", "--json"])).stdout!).bots.find((bot: { id: string }) => bot.id === atlas.id);
    expect(listed).toMatchObject({ id: atlas.id, retiredAt, mainThreadId: "Atlas-desk" });
    expect((await run(["list"])).stdout).toContain(retiredAt!.slice(0, 10));
    expect((await call("desk_status", null) as { bots: { botId: string; deskId: string }[] }).bots).toContainEqual(expect.objectContaining({ botId: atlas.id, deskId: "Atlas-desk" }));
    expect(await call("state_read", { botId: atlas.id, file: "SOUL.md" })).toMatchObject({ content: "You are Atlas." });
    expect((await call("bot_avatar_markup", { size: 24 }) as { avatars: { botId: string }[] }).avatars.map((avatar) => avatar.botId)).toContain(atlas.id);
    const current = host.store.require(atlas.id);
    await call("bot_update", { botId: atlas.id, name: "Atlas", role: "Retired chief", avatar: current.avatar, sectionId: null, linkedProjectIds: current.linkedProjectIds, soul: current.soul, expectedUpdatedAt: current.updatedAt, expectedStateHashes: current.stateHashes });
    expect(host.store.require(atlas.id)).toMatchObject({ role: "Retired chief", retiredAt });
  });
});

describe("a retired bot refuses new work", () => {
  it("refuses bb bots message to its desk but still delivers to its other live conversations", async () => {
    const { atlas, retire, run, send } = await setup();
    const { retiredAt } = await retire(atlas.id);
    for (const argv of [["message", "Atlas", "Please review"], ["message", atlas.id, "Reply", "--thread", "Atlas-desk"]]) {
      const result = await run(argv, { threadId: "Beryl-desk" });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(refusal(atlas, retiredAt!));
    }
    expect(send).not.toHaveBeenCalled();
    const reply = await run(["message", atlas.id, "Your answer", "--thread", "Atlas-child", "--json"], { threadId: "Beryl-desk" });
    expect(reply.exitCode).toBe(0);
    expect(JSON.parse(reply.stdout!)).toMatchObject({ botId: atlas.id, threadId: "Atlas-child", delivery: "sent" });
    expect(send).toHaveBeenCalledOnce();
  });

  it("lets every native dispatch into its desk and its live conversations proceed", async () => {
    const { host, atlas, retire } = await setup();
    host.store.bind("Atlas-child", atlas.id);
    host.threads.set("Unrelated", makeThreadResponse({ id: "Unrelated", projectId: "project", createdAt: 3 }));
    await retire(atlas.id);
    // A user typing, a system notice with no sender (a child's report or a
    // retry), an automation, and an agent's bb thread tell, joining or starting.
    const senders = [
      { initiator: "user", senderThreadId: null, origin: "app", originPluginId: null },
      { initiator: "system", senderThreadId: null, origin: null, originPluginId: null },
      { initiator: "user", senderThreadId: null, origin: "plugin", originPluginId: "automations" },
      { initiator: "agent", senderThreadId: "Atlas-child", origin: "cli", originPluginId: null },
      { initiator: "agent", senderThreadId: "Unrelated", origin: "cli", originPluginId: null },
    ] as const;
    for (const threadId of ["Atlas-desk", "Atlas-child"]) {
      for (const sender of senders) {
        for (const attempt of ["start-turn", "join-turn"] as const) {
          const decision = await host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({
            thread: host.threads.get(threadId)!, project: { id: "project" }, input: { blocks: [], text: "report" }, attempt, ...sender,
          }));
          expect(decision).toEqual({ action: "proceed" });
        }
      }
    }
  });

  it("refuses bb bots message --spawn without creating a conversation", async () => {
    const { host, atlas, retire, run } = await setup();
    const { retiredAt } = await retire(atlas.id);
    const result = await run(["message", "Atlas", "Take this over", "--spawn"], { threadId: "Beryl-desk" });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(refusal(atlas, retiredAt!));
    expect(host.spawns).toHaveLength(0);
  });

  it("refuses conversation_create (the + and New conversation actions) without joining a project", async () => {
    const { host, atlas, retire, call } = await setup();
    const { retiredAt } = await retire(atlas.id);
    for (const projectId of ["other", PERSONAL_ID]) {
      await expect(call("conversation_create", { botId: atlas.id, request: request(projectId) })).rejects.toThrow(refusal(atlas, retiredAt!));
    }
    expect(host.spawns).toHaveLength(0);
    expect(host.store.require(atlas.id).linkedProjectIds).toEqual(["project"]);
  });

  it("refuses conversation_fork from one of its conversations", async () => {
    const { host, atlas, retire, call } = await setup();
    host.threads.set("Atlas-desk", makeThreadResponse({ id: "Atlas-desk", projectId: "project", environmentId: "env-desk", createdAt: 1 }));
    const { retiredAt } = await retire(atlas.id);
    const fork = { ...request(), environment: { type: "reuse", environmentId: "env-desk" } };
    await expect(call("conversation_fork", { botId: atlas.id, sourceThreadId: "Atlas-desk", request: fork })).rejects.toThrow(refusal(atlas, retiredAt!));
    expect(host.harness.inspection.sdk.callsTo("threads.fork")).toHaveLength(0);
  });

  it("refuses conversation_assign, so no chat is dropped onto it", async () => {
    const { host, atlas, retire, call } = await setup();
    host.threads.set("chat", makeThreadResponse({ id: "chat", projectId: "other", createdAt: 3 }));
    const { retiredAt } = await retire(atlas.id);
    await expect(call("conversation_assign", { botId: atlas.id, threadId: "chat", placeFirst: false })).rejects.toThrow(refusal(atlas, retiredAt!));
    expect(host.store.owner("chat")).toBeNull();
    expect(host.store.require(atlas.id).linkedProjectIds).toEqual(["project"]);
  });

  it("stops routing new conversations in a project it owns", async () => {
    const { host, atlas, retire, call } = await setup();
    await call("state_apply", { botId: atlas.id, change: { target: "project", action: "own", projectId: "other" } });
    await retire(atlas.id);
    const thread = makeThreadResponse({ id: "new-chat", projectId: "other", status: "pending", originPluginId: null, createdAt: Date.now() + 1 });
    host.threads.set(thread.id, thread);
    expect((await host.harness.behavior.emitThreadEvent("thread.created", { thread })).errors).toEqual([]);
    await host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread, project: { id: "other" }, input: { blocks: [], text: "hello" } }));
    expect(host.store.owner(thread.id)).toBeNull();
    // Ownership and existing conversations stay as they were.
    expect(host.store.projectOwner("other")?.botId).toBe(atlas.id);
    expect(host.store.owner("Atlas-desk")).toBe(atlas.id);
  });

  it("still binds an older unbound child of a retired bot on a gate wake", async () => {
    const { host, atlas, retire } = await setup();
    const thread = makeThreadResponse({ id: "older", projectId: "project", parentThreadId: "Atlas-desk", createdAt: 2 });
    host.threads.set(thread.id, thread);
    await retire(atlas.id);
    await host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread, input: { blocks: [], text: "gate wake" } }));
    expect(host.store.owner(thread.id)).toBe(atlas.id);
  });

  it("refuses desk_replace and its desk model switch before changing anything", async () => {
    const { host, atlas, beryl, retire, call } = await setup();
    const { retiredAt } = await retire(atlas.id);
    for (const input of [{ botIds: [atlas.id] }, { botIds: [beryl.id, atlas.id], desk: SOL }, { botIds: [atlas.id], desk: SOL, until: new Date(Date.now() + 3600_000).toISOString() }]) {
      await expect(call("desk_replace", input)).rejects.toThrow(refusal(atlas, retiredAt!));
    }
    expect(host.spawns).toHaveLength(0);
    expect(host.harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(0);
    for (const bot of [atlas, beryl]) expect(host.store.require(bot.id).settings).toEqual({});
    expect(host.threads.get("Atlas-desk")!.archivedAt).toBeNull();
  });

  it("refuses settings writes that change its desk keys, at every settings boundary, and allows other edits", async () => {
    const { host, atlas, retire, call } = await setup();
    await call("state_apply", { botId: atlas.id, change: { target: "settings", action: "set", values: { desk: SOL, theme: "dark" } } });
    const { retiredAt } = await retire(atlas.id);
    const settings = () => host.store.require(atlas.id).settings;
    const tool = (change: unknown) => host.harness.behavior.callAgentTool("bot_update_state", change, { threadId: "Atlas-desk", projectId: "project" });
    const document = async (content: Record<string, unknown>) => {
      const { sha256 } = await call("state_read", { botId: atlas.id, file: "settings.json" }) as { sha256: string };
      return call("state_update", { botId: atlas.id, file: "settings.json", content: `${JSON.stringify(content, null, 2)}\n`, expectedSha256: sha256 });
    };
    const editor = (next: Record<string, unknown>) => {
      const current = host.store.require(atlas.id);
      return call("bot_update", { botId: atlas.id, name: current.name, role: current.role, avatar: current.avatar, sectionId: null, linkedProjectIds: current.linkedProjectIds, soul: current.soul, settings: next, expectedUpdatedAt: current.updatedAt, expectedStateHashes: current.stateHashes });
    };
    const override = { ...SOL, model: "gpt-6.1-mini", until: new Date(Date.now() + 3600_000).toISOString() };
    const writes = [
      () => call("state_apply", { botId: atlas.id, change: { target: "settings", action: "set", values: { desk: { ...SOL, reasoningLevel: "low" } } } }),
      () => call("state_apply", { botId: atlas.id, change: { target: "settings", action: "set", values: { deskOverride: override } } }),
      () => call("state_apply", { botId: atlas.id, change: { target: "settings", action: "unset", keys: ["desk"] } }),
      () => tool({ target: "settings", action: "set", values: { deskOverride: override } }),
      () => tool({ target: "settings", action: "unset", keys: ["desk"] }),
      () => document({ theme: "dark" }),
      () => document({ desk: SOL, deskOverride: override, theme: "dark" }),
      () => editor({ desk: { ...SOL, model: "other" }, theme: "dark" }),
    ];
    for (const write of writes) await expect(write()).rejects.toThrow(refusal(atlas, retiredAt!));
    expect(settings()).toEqual({ desk: SOL, theme: "dark" });
    // Other keys stay editable, and rewriting the same desk in another key order is not a change.
    const reordered = { reasoningLevel: SOL.reasoningLevel, model: SOL.model, providerId: SOL.providerId };
    await call("state_apply", { botId: atlas.id, change: { target: "settings", action: "set", values: { theme: "light" } } });
    await tool({ target: "settings", action: "set", values: { density: "compact" } });
    await document({ theme: "light", density: "compact", desk: reordered, note: "kept" });
    await editor({ desk: reordered, theme: "light", note: "edited" });
    expect(settings()).toEqual({ desk: reordered, theme: "light", note: "edited" });
    expect(host.store.require(atlas.id).retiredAt).toBe(retiredAt);
  });

  it("refuses moving or unassigning its desk, and lets its other conversations go", async () => {
    const { host, atlas, retire, call } = await setup();
    host.store.bind("Atlas-child", atlas.id);
    const { retiredAt } = await retire(atlas.id);
    await expect(call("main_set", { botId: atlas.id, threadId: "Atlas-child" })).rejects.toThrow(refusal(atlas, retiredAt!));
    await expect(call("conversation_unassign", { threadId: "Atlas-desk" })).rejects.toThrow(refusal(atlas, retiredAt!));
    expect(host.store.require(atlas.id).mainThreadId).toBe("Atlas-desk");
    expect(host.store.owner("Atlas-desk")).toBe(atlas.id);
    expect(await call("conversation_unassign", { threadId: "Atlas-child" })).toEqual({ ok: true, botId: atlas.id });
  });

  it("refuses bb bots desk by name, and desk --all skips it", async () => {
    const { host, atlas, beryl, retire, run } = await setup();
    const { retiredAt } = await retire(atlas.id);
    const named = await run(["desk", "Atlas", "--provider", "codex", "--model", "gpt-6.1-sol", "--reasoning", "high"]);
    expect(named.exitCode).toBe(1);
    expect(named.stderr).toMatch(refusal(atlas, retiredAt!));
    expect(host.store.require(atlas.id).settings).toEqual({});
    expect(host.spawns).toHaveLength(0);
    const all = await run(["desk", "--all", "--json"]);
    expect(all.exitCode).toBe(0);
    expect(JSON.parse(all.stdout!).results.map((result: { botId: string }) => result.botId)).toEqual([beryl.id]);
    expect(host.threads.get("Atlas-desk")!.archivedAt).toBeNull();
    expect(host.threads.get("Beryl-desk")!.archivedAt).not.toBeNull();
  });

  it("gives a retired bot's live conversations a direct reply command and its desk none", async () => {
    const { atlas } = await setup();
    const retiredBot = { ...atlas, retiredAt: "2026-12-07T12:00:00.000Z" };
    const fromChild = frameBotMessage({ threadId: "Atlas-child", bot: retiredBot }, "Status update");
    expect(fromChild).toContain("bb thread tell 'Atlas-child' '<reply>' --mode queue");
    expect(fromChild).not.toContain(`bb bots message '${atlas.id}'`);
    const fromDesk = frameBotMessage({ threadId: "Atlas-desk", bot: retiredBot }, "Last word");
    expect(fromDesk).toContain("retired bot's desk; no reply address is given");
    expect(fromDesk).not.toMatch(/bb thread tell|bb bots message/);
  });
});

describe("retirement is serialized with the work it refuses", () => {
  // Holds the first project lookup a start's join makes, so a retirement
  // arrives while that start or desk replacement is in flight.
  function holdJoin(host: Awaited<ReturnType<typeof setup>>["host"]) {
    let release!: () => void, reached!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const joining = new Promise<void>((resolve) => { reached = resolve; });
    let armed = true;
    const standard = [project(), project("other")];
    host.harness.inspection.sdk.stub("projects.list", async (args?: { includePersonal?: boolean }) => {
      if (args?.includePersonal) return [...standard, { ...project(PERSONAL_ID), kind: "personal" as const, sources: [] }];
      if (armed) { armed = false; reached(); await released; }
      return standard;
    });
    return { joining, release };
  }

  it("lets a start that began first finish, join and spawn before the retirement lands", async () => {
    const { host, atlas, retire, call } = await setup();
    const { joining, release } = holdJoin(host);
    const started = call("conversation_create", { botId: atlas.id, request: request("other") });
    await joining;
    const retiring = retire(atlas.id);
    release();
    const [start, retirement] = await Promise.allSettled([started, retiring]);
    expect(start.status).toBe("fulfilled");
    expect(host.spawns).toHaveLength(1);
    expect(host.store.require(atlas.id).linkedProjectIds).toContain("other");
    expect(retirement.status).toBe("fulfilled");
    expect(host.store.require(atlas.id).retiredAt).toBeTruthy();
  });

  it("lets a desk replacement that began first finish, model included, before the retirement lands", async () => {
    const { host, atlas, retire, call } = await setup();
    const { joining, release } = holdJoin(host);
    const replacing = call("desk_replace", { botIds: [atlas.id], desk: SOL }) as Promise<{ results: { botId: string; newDeskId: string | null; error?: string }[] }>;
    await joining;
    const retiring = retire(atlas.id);
    release();
    const [{ results: [result] }] = await Promise.all([replacing, retiring]);
    expect(result).toMatchObject({ botId: atlas.id, newDeskId: expect.any(String) });
    expect(result!.error).toBeUndefined();
    const bot = host.store.require(atlas.id);
    expect(bot).toMatchObject({ mainThreadId: result!.newDeskId, settings: { desk: SOL }, retiredAt: expect.any(String) });
    expect(host.threads.get("Atlas-desk")!.archivedAt).not.toBeNull();
  });

  it("refuses a bot that retired while an earlier bot in the same replacement ran, before any change", async () => {
    const { host, atlas, beryl, retire, call } = await setup();
    const { joining, release } = holdJoin(host);
    const replacing = call("desk_replace", { botIds: [beryl.id, atlas.id], desk: SOL }) as Promise<{ results: { botId: string; newDeskId: string | null; error?: string }[] }>;
    await joining;
    const { retiredAt } = await retire(atlas.id);
    release();
    const { results } = await replacing;
    expect(results.map((entry) => [entry.botId, Boolean(entry.newDeskId)])).toEqual([[beryl.id, true], [atlas.id, false]]);
    expect(results[1]!.error).toMatch(refusal(atlas, retiredAt!));
    expect(host.store.require(atlas.id)).toMatchObject({ mainThreadId: "Atlas-desk", settings: {} });
    expect(host.threads.get("Atlas-desk")!.archivedAt).toBeNull();
    expect(host.spawns).toHaveLength(1);
  });
});

describe("unretire", () => {
  it("restores messages, new conversations and desk replacement", async () => {
    const { host, atlas, retire, call, run, send } = await setup();
    await retire(atlas.id);
    await retire(atlas.id, false);
    expect((await run(["message", "Atlas", "Welcome back"], { threadId: "Beryl-desk" })).exitCode).toBe(0);
    expect(send).toHaveBeenCalledOnce();
    const created = await call("conversation_create", { botId: atlas.id, request: request() }) as { threadId: string };
    expect(host.store.owner(created.threadId)).toBe(atlas.id);
    const [result] = (await call("desk_replace", { botIds: [atlas.id] }) as { results: { error?: string; newDeskId: string | null }[] }).results;
    expect(result!.error).toBeUndefined();
    expect(result!.newDeskId).toBeTruthy();
  });

  it("goes through bb bots unretire as well", async () => {
    const { atlas, run } = await setup();
    expect((await run(["retire", atlas.id])).stdout).toMatch(/^Retired Atlas/);
    expect((await run(["message", "Atlas", "Hi"], { threadId: "Beryl-desk" })).exitCode).toBe(1);
    expect((await run(["unretire", "Atlas"])).stdout).toMatch(/^Unretired Atlas/);
    expect((await run(["message", "Atlas", "Hi"], { threadId: "Beryl-desk" })).exitCode).toBe(0);
    expect((await run(["unretire", "Atlas"])).stdout).toContain("is not retired");
    for (const argv of [["retire"], ["retire", "Atlas", "Beryl"], ["retire", "missing"], ["unretire", "Atlas", "--all"]]) expect((await run(argv)).exitCode).toBe(1);
  });
});

describe("@ mentions", () => {
  it("still finds a retired bot but says it takes no work", async () => {
    const { host, atlas, retire } = await setup();
    await retire(atlas.id);
    const provider = host.harness.inspection.registrations.mentionProviders.find((entry) => entry.id === "bots")!;
    const [item] = await provider.search({ trigger: "@", query: "Atlas", projectId: null, threadId: null });
    expect(item).toMatchObject({ id: atlas.id, subtitle: expect.stringMatching(/^Retired · /) });
    const resolved = JSON.stringify(await provider.resolve(atlas.id));
    expect(resolved).toContain("retired on");
    expect(resolved).toContain("It takes no new work; do not delegate to it.");
    expect(resolved).not.toContain("bb bots message");
  });
});

describe("retirement during nesting and delivery", () => {
  it("refuses nesting an older chat under a retired bot before changing its parent", async () => {
    const { host, atlas, call, retire } = await setup();
    host.threads.set("plain", makeThreadResponse({ id: "plain", createdAt: 1, projectId: "project" }));
    await retire(atlas.id);
    await expect(call("conversation_nest", { threadId: "plain", parentThreadId: "Atlas-child" })).rejects.toThrow(/retired/);
    expect(host.threads.get("plain")!.parentThreadId).toBeNull();
  });

  it("holds retirement until the host accepts an in-flight desk send", async () => {
    const { host, atlas, run, retire } = await setup();
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    host.harness.inspection.sdk.stub("threads.send", async () => {
      enter(); await released;
      return { ok: true, delivery: "sent" } as const;
    });
    const sending = run(["message", atlas.id, "work"]);
    await entered;
    const retiring = retire(atlas.id);
    try {
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(host.store.require(atlas.id).retiredAt).toBeUndefined();
    } finally { release(); await Promise.all([sending, retiring]); }
  });
});

describe("ownership across SDK boundaries", () => {
  it("configures an older unbound grandchild before its first dispatch and after a reload", async () => {
    const { host, atlas, retire } = await setup();
    const child = makeThreadResponse({ id: "older-grandchild", parentThreadId: "Atlas-child", createdAt: 3 });
    host.threads.set(child.id, child);
    // The children predate plugin activation and have no creation event to replay.
    await host.reload();
    await retire(atlas.id);
    const configure = () => host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: child }));
    expect((await configure()).instructions).toContain("You are Atlas.");
    await host.reload();
    expect((await configure()).instructions).toContain("You are Atlas.");
    expect(host.store.owner(child.id)).toBeNull();
  });

  it("rechecks the desk pointer when retirement wins during sender lookup", async () => {
    const { host, atlas, beryl, send, retire, run, call } = await setup();
    const sender = makeThreadResponse({ id: "sender", parentThreadId: "Beryl-desk", createdAt: 3 });
    host.threads.set(sender.id, sender);
    let resume!: () => void, arrive!: () => void;
    const paused = new Promise<void>(r => { arrive = r; });
    const resumed = new Promise<void>(r => { resume = r; });
    host.harness.inspection.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === sender.id) { arrive(); await resumed; }
      return host.threads.get(threadId)!;
    });
    const sending = run(["message", atlas.id, "reply", "--thread", "Atlas-child"], { threadId: sender.id });
    await paused;
    try {
      await call("main_set", { botId: atlas.id, threadId: "Atlas-child" });
      await retire(atlas.id);
    } finally { resume(); }
    expect((await sending).stderr).toMatch(/retired/);
    expect(send).not.toHaveBeenCalled();
    expect(host.store.require(beryl.id).retiredAt).toBeUndefined();
  });
});

it("preserves an unbound live child's identity when nesting would take it out of its retired bot", async () => {
  const { host, atlas, call, retire } = await setup();
  await retire(atlas.id);
  await expect(call("conversation_nest", { threadId: "Atlas-child", parentThreadId: "Beryl-desk" })).rejects.toThrow(/retired/);
  expect(host.threads.get("Atlas-child")!.parentThreadId).toBe("Atlas-desk");
});

it("selects the current desk after a preceding lifecycle operation replaces it", async () => {
  const { host, atlas, run } = await setup();
  const replace = async () => {
    const result = await run(["desk", atlas.id, "--json"]);
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout!).results[0] as { oldDeskId: string; newDeskId: string };
  };
  const [first, second] = await Promise.all([replace(), replace()]);
  expect(second.oldDeskId).toBe(first.newDeskId);
  expect(host.threads.get("Atlas-child")!.parentThreadId).toBe(second.newDeskId);
});

describe("continuing work after retirement", () => {
  it.each(["list", "desk_status"])("%s reports the saved desk through reordering, archival and a missing pointer", async reader => {
    const { host, atlas, run, retire, call } = await setup();
    host.store.bind("alternative", atlas.id);
    host.threads.set("alternative", makeThreadResponse({ id: "alternative", projectId: "project", createdAt: 3 }));
    host.store.mutate(atlas.id, bot => ({ ...bot, threadOrder: ["alternative", "Atlas-desk"] }));
    const reported = async () => {
      if (reader === "list") return JSON.parse((await run(["list", "--json"])).stdout!).bots[0].mainThreadId;
      const { bots } = await call("desk_status", null) as { bots: { botId: string; deskId: string | null }[] };
      return bots.find(bot => bot.botId === atlas.id)!.deskId;
    };
    expect(await reported()).toBe("alternative");
    await retire(atlas.id);
    expect(await reported()).toBe("Atlas-desk");
    host.threads.set("Atlas-desk", { ...host.threads.get("Atlas-desk")!, archivedAt: 8 });
    expect(await reported()).toBe("Atlas-desk");
    await retire(atlas.id, false);
    expect(await reported()).toBe("alternative");
    host.store.mutate(atlas.id, bot => ({ ...bot, mainThreadId: null }));
    await retire(atlas.id);
    expect(await reported()).toBeNull();
  });

  it.each(["parentThreadId", "sourceThreadId"] as const)("inherits a live child's identity via %s before and after unretire", async link => {
    const { host, atlas, retire } = await setup();
    host.store.bind("Atlas-child", atlas.id);
    await retire(atlas.id);
    const thread = makeThreadResponse({ id: "continuation", [link]: "Atlas-child", createdAt: Date.now(), projectId: "other", status: "pending" });
    host.threads.set(thread.id, thread);
    const config = () => host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread }));
    const read = () => host.harness.behavior.callAgentTool("bot_read_state", { target: "identity" }, { threadId: thread.id, projectId: "other" });
    expect((await config()).instructions).toContain("You are Atlas.");
    expect(JSON.parse(await read() as string).botId).toBe(atlas.id);
    expect(host.store.owner(thread.id)).toBeNull();
    if (link === "parentThreadId") {
      expect((await host.harness.behavior.emitThreadEvent("thread.created", { thread })).errors).toEqual([]);
    } else {
      const decision = await host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread }));
      expect(decision).toEqual({ action: "proceed" });
    }
    expect(host.store.owner(thread.id)).toBe(atlas.id);
    expect(host.store.require(atlas.id).linkedProjectIds).toContain("other");
    await retire(atlas.id, false);
    await host.reload();
    expect((await config()).instructions).toContain("You are Atlas.");
    expect(JSON.parse(await read() as string).botId).toBe(atlas.id);
  });

  it("refuses plugin nesting into a retired parent even when the moved chat is already bound", async () => {
    const { host, atlas, retire, call } = await setup();
    await retire(atlas.id);
    await expect(call("conversation_nest", { threadId: "Beryl-desk", parentThreadId: "Atlas-child" })).rejects.toThrow(/retired/);
    expect(host.threads.get("Beryl-desk")!.parentThreadId).toBeNull();
  });
});

it("refuses plugin nesting that would give an unbound fork to its retired source", async () => {
  const { host, atlas, retire, call } = await setup();
  host.threads.set("parent", makeThreadResponse({ id: "parent", parentThreadId: "Beryl-desk", projectId: "project" }));
  host.threads.set("fork", makeThreadResponse({ id: "fork", sourceThreadId: "Atlas-desk", parentThreadId: "Beryl-desk", projectId: "project", createdAt: 1 }));
  await retire(atlas.id);
  await expect(call("conversation_nest", { threadId: "fork", parentThreadId: "parent" })).rejects.toThrow(/retired/);
  expect(host.threads.get("fork")!.parentThreadId).toBe("Beryl-desk");
});

describe("native ancestry changes during plugin operations", () => {
  it("restores the previous parent if the nest destination moves to a retired branch during update", async () => {
    const { host, atlas, retire, call } = await setup();
    const { retiredAt } = await retire(atlas.id);
    for (const [id, parentThreadId] of [["destination", "Beryl-desk"], ["chat", "previous"], ["previous", null]] as const) {
      host.threads.set(id, makeThreadResponse({ id, parentThreadId, projectId: "project" }));
    }
    host.harness.inspection.sdk.stub("threads.update", async ({ threadId, parentThreadId }) => {
      if (parentThreadId === "destination") host.threads.set("destination", { ...host.threads.get("destination")!, parentThreadId: "Atlas-child" });
      const updated = { ...host.threads.get(threadId)!, parentThreadId };
      host.threads.set(threadId, updated);
      return updated;
    });
    await expect(call("conversation_nest", { threadId: "chat", parentThreadId: "destination" })).rejects.toThrow(refusal(atlas, retiredAt!));
    expect(host.threads.get("chat")!.parentThreadId).toBe("previous");
    expect(host.store.owner("chat")).toBeNull();
  });

  it("rechecks an assignment after project discovery before binding or joining", async () => {
    const { host, atlas, beryl, retire, call } = await setup();
    await retire(atlas.id);
    host.threads.set("chat", makeThreadResponse({ id: "chat", projectId: "other" }));
    await call("bots_list", null);
    host.harness.inspection.sdk.stub("projects.list", async () => {
      host.threads.set("chat", { ...host.threads.get("chat")!, parentThreadId: "Atlas-desk" });
      return host.projects;
    });
    await expect(call("conversation_assign", { botId: beryl.id, threadId: "chat" })).rejects.toThrow(/another bot|retired/);
    expect(host.store.owner("chat")).toBeNull();
    expect(host.store.require(beryl.id).linkedProjectIds).not.toContain("other");
  });

  it("does not bind or prompt a fork if its inherited source moves to a retired bot during fork", async () => {
    const { host, atlas, beryl, retire, call, send } = await setup();
    await retire(atlas.id);
    const source = makeThreadResponse({ id: "source", parentThreadId: "Beryl-desk", projectId: "project", environmentId: "env" });
    host.threads.set(source.id, source);
    host.harness.inspection.sdk.stub("threads.fork", async () => {
      host.threads.set(source.id, { ...source, parentThreadId: "Atlas-child" });
      const fork = makeThreadResponse({ id: "fork", sourceThreadId: source.id, projectId: "project" });
      host.threads.set(fork.id, fork);
      return fork;
    });
    await expect(call("conversation_fork", { botId: beryl.id, sourceThreadId: source.id, request: { ...request(), environment: { type: "reuse", environmentId: "env" } } })).rejects.toThrow(/retired/);
    expect(host.harness.inspection.sdk.callsTo("threads.fork")[0]![0]).not.toHaveProperty("input");
    expect(send).not.toHaveBeenCalled();
    expect(host.store.owner("fork")).toBeNull();
  });

  it("detaches a new handoff when its sender moves to a retired branch during spawn", async () => {
    const { host, atlas, beryl, retire, run } = await setup();
    await retire(atlas.id);
    host.threads.set("sender", makeThreadResponse({ id: "sender", projectId: "project" }));
    const set = host.threads.set.bind(host.threads);
    vi.spyOn(host.threads, "set").mockImplementation((id, row) => {
      if (row.parentThreadId === "sender") set("sender", { ...host.threads.get("sender")!, parentThreadId: "Atlas-child" });
      return set(id, row);
    });
    const result = await run(["message", beryl.id, "--spawn", "Continue"], { threadId: "sender" });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/retired/);
    const spawned = [...host.threads.values()].find(row => row.originPluginId === host.bb.pluginId)!;
    expect(spawned.parentThreadId).toBeNull();
    expect(host.store.owner(spawned.id)).toBe(beryl.id);
    expect(host.store.require(beryl.id).threadOrder).toEqual(["Beryl-desk", spawned.id]);
  });

  it("restores a desk whose inherited owner changes inside the archive", async () => {
    const { host, atlas, beryl, retire, call } = await setup();
    await retire(atlas.id);
    host.threads.set("source", makeThreadResponse({ id: "source", parentThreadId: "Beryl-desk", archivedAt: 3 }));
    host.threads.set("desk", makeThreadResponse({ id: "desk", sourceThreadId: "source", projectId: "project" }));
    host.store.save({ ...host.store.require(beryl.id), threadOrder: ["desk"] });
    host.harness.inspection.sdk.stub("threads.archive", async ({ threadId }) => {
      host.threads.set("source", { ...host.threads.get("source")!, parentThreadId: "Atlas-child" });
      host.threads.set(threadId, { ...host.threads.get(threadId)!, archivedAt: 4 });
      return { ok: true, archivedThreadIds: [threadId] };
    });
    host.harness.inspection.sdk.stub("threads.unarchive", async ({ threadId }) => {
      host.threads.set(threadId, { ...host.threads.get(threadId)!, archivedAt: null });
      return host.threads.get(threadId)!;
    });
    const result = await call("desk_replace", { botIds: [beryl.id] });
    expect(result).toMatchObject({ results: [{ oldDeskId: "desk", error: expect.stringMatching(/retired/) }] });
    expect(host.threads.get("desk")!.archivedAt).toBeNull();
    expect(host.store.owner("desk")).toBeNull();
  });
});

it("resolves hidden ancestors in bounded read-only batches, including retired and plain owners", async () => {
  const { host, atlas, retire, call } = await setup();
  await retire(atlas.id);
  host.threads.set("archived", makeThreadResponse({ id: "archived", parentThreadId: "Atlas-desk", archivedAt: 3 }));
  for (const id of ["fork", "sibling"]) host.threads.set(id, makeThreadResponse({ id, sourceThreadId: "archived" }));
  host.threads.set("plain", makeThreadResponse({ id: "plain" }));
  const before = host.store.bindings();
  expect(await call("conversation_owners", { threadIds: ["fork", "sibling", "plain"] })).toEqual({ owners: [
    { threadId: "fork", botId: atlas.id }, { threadId: "sibling", botId: atlas.id }, { threadId: "plain", botId: null },
  ] });
  expect(host.harness.inspection.sdk.callsTo("threads.get").filter(([arg]) => (arg as { threadId: string }).threadId === "archived")).toHaveLength(1);
  await expect(call("conversation_owners", { threadIds: Array.from({ length: 65 }, (_, i) => String(i)) })).rejects.toThrow();
  expect(host.store.bindings()).toEqual(before);
});

it("binds a fork with stable ancestry before delivering its original composer input", async () => {
  const { host, atlas, call } = await setup();
  const source = { ...host.threads.get("Atlas-child")!, environmentId: "env" };
  host.threads.set(source.id, source);
  const fork = makeThreadResponse({ id: "new-fork", sourceThreadId: source.id, projectId: "project" });
  host.harness.inspection.sdk.stub("threads.fork", async () => { host.threads.set(fork.id, fork); return fork; });
  const delivery = vi.fn(async () => {
    expect(host.store.owner(fork.id)).toBe(atlas.id);
    return { ok: true, delivery: "sent" };
  });
  host.harness.inspection.sdk.stub("threads.send", delivery);
  const input = request().input;
  expect(await call("conversation_fork", { botId: atlas.id, sourceThreadId: source.id, request: { ...request(), environment: { type: "reuse", environmentId: "env" } } })).toEqual({ threadId: fork.id });
  expect(delivery).toHaveBeenCalledWith(expect.objectContaining({ threadId: fork.id, input }));
});

it("checks inherited ownership at the main pointer write after inspecting archive state", async () => {
  const { host, atlas, beryl, retire, call } = await setup();
  await retire(atlas.id);
  const row = makeThreadResponse({ id: "candidate", parentThreadId: "Beryl-desk", projectId: "project" });
  host.threads.set(row.id, row);
  host.harness.inspection.sdk.stub("threads.get", async ({ threadId }) => {
    const snapshot = host.threads.get(threadId)!;
    if (threadId === row.id) host.threads.set(row.id, { ...row, parentThreadId: "Atlas-child" });
    return snapshot;
  });
  await expect(call("main_set", { botId: beryl.id, threadId: row.id })).rejects.toThrow(/does not belong|retired/);
  expect(host.store.require(beryl.id).mainThreadId).toBe("Beryl-desk");
});

it("leaves a child in its new native location when it moves during desk replacement", async () => {
  const { host, atlas, beryl, retire, call } = await setup();
  await retire(atlas.id);
  host.threads.set("worker", makeThreadResponse({ id: "worker", projectId: "project", parentThreadId: "Beryl-desk" }));
  const set = host.threads.set.bind(host.threads);
  vi.spyOn(host.threads, "set").mockImplementation((id, row) => {
    if (row.originPluginId === host.bb.pluginId) set("worker", { ...host.threads.get("worker")!, parentThreadId: "Atlas-child" });
    return set(id, row);
  });
  const result = await call("desk_replace", { botIds: [beryl.id] });
  expect(result).toMatchObject({ results: [{ moved: [] }] });
  expect(host.threads.get("worker")).toMatchObject({ parentThreadId: "Atlas-child", archivedAt: null });
});

it("restores a live child that arrives inside a cascading desk archive", async () => {
  const { host, beryl, call } = await setup();
  const newcomer = makeThreadResponse({ id: "late-child", projectId: "project", parentThreadId: "Beryl-desk" });
  host.harness.inspection.sdk.stub("threads.archive", async ({ threadId }) => {
    host.threads.set(threadId, { ...host.threads.get(threadId)!, archivedAt: 5 });
    host.threads.set(newcomer.id, { ...newcomer, archivedAt: 5 });
    return { ok: true, archivedThreadIds: [threadId, newcomer.id] };
  });
  host.harness.inspection.sdk.stub("threads.unarchive", async ({ threadId }) => {
    host.threads.set(threadId, { ...host.threads.get(threadId)!, archivedAt: null });
    return host.threads.get(threadId)!;
  });
  expect(await call("desk_replace", { botIds: [beryl.id] })).toMatchObject({ results: [{ error: expect.any(String) }] });
  expect(host.threads.get(newcomer.id)!.archivedAt).toBeNull();
  expect(host.threads.get("Beryl-desk")!.archivedAt).toBeNull();
});

it("withholds the first fork input if the new fork itself lands under a retired parent", async () => {
  const { host, atlas, beryl, call, retire, send } = await setup();
  await retire(atlas.id);
  const source = { ...host.threads.get("Beryl-desk")!, environmentId: "env" };
  host.threads.set(source.id, source);
  host.harness.inspection.sdk.stub("threads.fork", async () => {
    const fork = makeThreadResponse({ id: "fork", projectId: "project", sourceThreadId: source.id, parentThreadId: "Atlas-desk" });
    host.threads.set(fork.id, fork);
    return fork;
  });
  await expect(call("conversation_fork", { botId: beryl.id, sourceThreadId: source.id, request: { ...request(), environment: { type: "reuse", environmentId: "env" } } })).rejects.toThrow(/retired/);
  expect(host.store.owner("fork")).toBeNull();
  expect(send).not.toHaveBeenCalled();
});
