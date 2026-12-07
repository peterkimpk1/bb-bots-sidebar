// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { rpcContract } from "../contract";
import { renderSlot } from "./sidebar-host";
import { bot, personalProjectId, thread } from "./fixtures";

const app = await loadPluginApp(() => import("../app"));
afterEach(cleanup);

const active = { ...bot, id: "active", name: "Active bot", mainThreadId: "active-desk" };
const retired = { ...bot, id: "retired", name: "Retired bot", mainThreadId: "retired-desk", order: 1, retiredAt: "2026-12-07T12:00:00.000Z" };
const later = { ...bot, id: "later", name: "Later bot", mainThreadId: "later-desk", order: 2 };

type OwnerLookup = (input: unknown) => Promise<{ owners: { threadId: string; botId: string | null }[] }>;
async function mount(extraRows: ReturnType<typeof thread>[] = [], owners: OwnerLookup = async () => ({ owners: [] })) {
  const bots = [active, retired, later];
  const rows = [
    thread("active-desk", 100), thread("retired-desk", 99), thread("retired-child", 98, { parentThreadId: "retired-desk" }),
    thread("later-desk", 97), thread("unassigned", 96), ...extraRows,
  ];
  const slot = renderSlot(app.threadLists[0]!, {
    activeThreadId: "active-desk", activeProjectId: "project", isCompactViewport: false, onNavigate: vi.fn(), searchQuery: "",
  }, {
    sidebarThreads: {
      projects: [{ id: "project", name: "Shared project", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }],
      threads: rows,
    },
    rpc: {
      bots_list: () => rpcContract.bots_list.output.parse({
        bots, sections: [], personalProjectId, hosts: [{ id: "host", name: "Local", connected: true }], projects: [{ id: "project", name: "Shared project" }], warnings: [],
        threadBindings: bots.map((entry) => ({ botId: entry.id, threadId: entry.mainThreadId })),
      }),
      conversation_owners: owners,
      bots_reorder: () => ({ ok: true }),
    },
  });
  await slot.findByText("Active bot");
  return slot;
}

it("leaves retired bots out of the bot list and keeps their conversations out of Chats", async () => {
  const slot = await mount();
  expect(slot.getByText("Later bot")).toBeTruthy();
  expect(slot.queryByText("Retired bot")).toBeNull();
  for (const id of ["retired-desk", "retired-child"]) expect(slot.container.querySelector(`[data-sidebar-thread-id="${id}"]`)).toBeNull();
  expect(slot.container.querySelector('.recent-row [data-sidebar-thread-id="unassigned"]')).not.toBeNull();
  expect(slot.queryByRole("button", { name: "New conversation with Retired bot" })).toBeNull();
});

it("does not offer a retired bot when assigning a chat", async () => {
  const slot = await mount();
  fireEvent.contextMenu(slot.getByText("Conversation unassigned"));
  fireEvent.click(await slot.findByRole("menuitem", { name: "Assign to bot…" }));
  const dialog = await slot.findByRole("dialog", { name: "Assign conversation to bot" });
  fireEvent.keyDown(within(dialog).getByRole("combobox", { name: "Bot" }), { key: "ArrowDown" });
  expect(within(document.body).getAllByRole("option").map((option) => option.textContent)).toEqual(["Active bot", "Later bot"]);
});

it("keeps retired bots in place when visible bots are reordered", async () => {
  const slot = await mount();
  const dataTransfer = { effectAllowed: "", setData: vi.fn() };
  fireEvent.dragStart(slot.getByText("Later bot").closest<HTMLElement>(".project-row")!, { dataTransfer });
  const target = slot.getByText("Active bot").closest(".project-group")!;
  fireEvent.dragOver(target, { dataTransfer });
  fireEvent.drop(target, { dataTransfer });
  await waitFor(() => expect(slot.inspection.rpcCalls).toContainEqual({ method: "bots_reorder", input: { bots: [
    { botId: "later", sectionId: null }, { botId: "active", sectionId: null }, { botId: "retired", sectionId: null },
  ] } }));
});

it("groups a fork of an absent source under its resolved bot and offers no assignment while resolving or after", async () => {
  let finish!: () => void;
  const lookup = vi.fn(async (_input: unknown) => {
    await new Promise<void>(resolve => { finish = resolve; });
    return { owners: [{ threadId: "fork", botId: active.id }] };
  });
  const slot = await mount([thread("fork", 110, { sourceThreadId: "archived-child" })], lookup);
  expect(slot.container.querySelector('.recent-row [data-sidebar-thread-id="fork"]')).toBeNull();
  await waitFor(() => expect(lookup).toHaveBeenCalled());
  finish();
  fireEvent.click(slot.getByRole("button", { name: "Expand conversations for Active bot" }));
  fireEvent.contextMenu(await slot.findByText("Conversation fork"));
  await slot.findByRole("menuitem", { name: "Rename…" });
  expect(slot.queryByRole("menuitem", { name: "Assign to bot…" })).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(slot.inspection.rpcCalls.filter(row => row.method === "conversation_owners")).toEqual([{ method: "conversation_owners", input: { threadIds: ["fork"] } }]);
});

it("discards an older unassigned result after a hidden ancestor changes owner", async () => {
  let release!: () => void;
  const lookup = vi.fn<OwnerLookup>()
    .mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { owners: [{ threadId: "fork", botId: null }] };
    })
    .mockResolvedValue({ owners: [{ threadId: "fork", botId: retired.id }] });
  const slot = await mount([thread("fork", 110, { sourceThreadId: "archived-child" })], lookup);
  await waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
  await slot.behavior.emitRealtime("project-bots-changed", {});
  await waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
  await act(async () => release());
  expect(slot.queryByText("Conversation fork")).toBeNull();
  expect(slot.getByText("Conversation unassigned")).toBeTruthy();
});

it("batches hidden-ancestor lookups and shows a confirmed plain fork in Chats", async () => {
  const rows = Array.from({ length: 65 }, (_, i) => thread(`fork-${i}`, 101 + i, { sourceThreadId: "archived" }));
  const lookup = vi.fn(async (input: unknown) => ({ owners: (input as { threadIds: string[] }).threadIds.map(threadId => ({ threadId, botId: null })) }));
  const slot = await mount(rows, lookup);
  await slot.findByText("Conversation fork-64");
  expect(lookup.mock.calls.map(([input]) => (input as { threadIds: string[] }).threadIds.length)).toEqual([64, 1]);
  fireEvent.contextMenu(slot.getByText("Conversation fork-64"));
  expect(await slot.findByRole("menuitem", { name: "Assign to bot…" })).toBeTruthy();
  expect(lookup).toHaveBeenCalledTimes(2);
});
