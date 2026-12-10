import { afterEach, expect, it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { rpcContract } from "../contract";
import { backend, project } from "./backend-fixture";

// Readers whose thread data has no fork source (Cursor Sidebar) take each live
// conversation's owner from bots_list, resolved the way this plugin resolves it.

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

type Owner = { threadId: string; botId: string };

async function setup() {
  const host = await backend([project()]); hosts.push(host);
  const x = await host.create("Xavier"), y = await host.create("Yara");
  const add = (id: string, links: { parentThreadId?: string; sourceThreadId?: string; archivedAt?: number } = {}) =>
    host.threads.set(id, makeThreadResponse({ id, projectId: "project", createdAt: host.threads.size + 1, ...links }));
  for (const [bot, desk] of [[x, "X desk"], [y, "Y desk"]] as const) {
    add(desk);
    host.store.bind(desk, bot.id);
  }
  const list = async () => rpcContract.bots_list.output.parse(await host.harness.behavior.callRpc("bots_list", null));
  const owners = async () => {
    const { threadOwners } = await list();
    return Object.fromEntries((threadOwners ?? []).map(({ threadId, botId }: Owner) => [threadId, botId]));
  };
  return { host, x, y, add, list, owners };
}

it("names an unbound fork of X's desk, nested under an unbound child of Y's desk, as X's", async () => {
  const { x, y, add, owners } = await setup();
  add("Y child", { parentThreadId: "Y desk" });
  add("Fork", { parentThreadId: "Y child", sourceThreadId: "X desk" });
  expect(await owners()).toEqual({ "X desk": x.id, "Y desk": y.id, "Y child": y.id, Fork: x.id });
});

it("follows multi-hop parent and fork chains, including an archived fork source", async () => {
  const { x, y, add, owners } = await setup();
  add("Y child", { parentThreadId: "Y desk" });
  add("Fork", { parentThreadId: "Y child", sourceThreadId: "X desk" });
  // A child and grandchild of the fork inherit through it.
  add("Fork child", { parentThreadId: "Fork" });
  add("Fork grandchild", { parentThreadId: "Fork child" });
  // A root fork of the grandchild walks its source chain back to X.
  add("Fork of grandchild", { sourceThreadId: "Fork grandchild" });
  // A root fork whose source is archived still reaches X through that source's parent.
  add("X archived", { parentThreadId: "X desk", archivedAt: 1 });
  add("Fork of archived", { sourceThreadId: "X archived" });
  // Nothing bound on either chain.
  add("Loose");
  add("Fork of loose", { sourceThreadId: "Loose" });
  expect(await owners()).toEqual({
    "X desk": x.id, "Y desk": y.id, "Y child": y.id, Fork: x.id, "Fork child": x.id,
    "Fork grandchild": x.id, "Fork of grandchild": x.id, "Fork of archived": x.id,
  });
});

it("agrees with conversation_owners for every live conversation", async () => {
  const { host, add, owners } = await setup();
  add("Y child", { parentThreadId: "Y desk" });
  add("Fork", { parentThreadId: "Y child", sourceThreadId: "X desk" });
  add("Fork child", { parentThreadId: "Fork" });
  add("Loose");
  const listed = await owners();
  const ids = [...host.threads.keys()];
  const { owners: resolved } = await host.harness.behavior.callRpc("conversation_owners", { threadIds: ids }) as { owners: { threadId: string; botId: string | null }[] };
  expect(Object.fromEntries(resolved.filter((row) => row.botId).map((row) => [row.threadId, row.botId]))).toEqual(listed);
});

it("keeps bots_list working without threadOwners when the conversation listing fails", async () => {
  const { host, x, list } = await setup();
  host.harness.inspection.sdk.stub("threads.list", async () => { throw new Error("listing unavailable"); });
  const answer = await list();
  expect(answer.threadOwners).toBeUndefined();
  expect(answer.threadBindings).toContainEqual({ threadId: "X desk", botId: x.id });
});
