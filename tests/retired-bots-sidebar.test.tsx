// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { rpcContract } from "../contract";
import { renderSlot } from "./sidebar-host";
import { bot, personalProjectId, thread } from "./fixtures";

const app = await loadPluginApp(() => import("../app"));
afterEach(cleanup);

const active = { ...bot, id: "active", name: "Active bot", mainThreadId: "active-desk" };
const retired = { ...bot, id: "retired", name: "Retired bot", mainThreadId: "retired-desk", order: 1, retiredAt: "2026-12-07T12:00:00.000Z" };
const later = { ...bot, id: "later", name: "Later bot", mainThreadId: "later-desk", order: 2 };

async function mount() {
  const bots = [active, retired, later];
  const rows = [
    thread("active-desk", 100), thread("retired-desk", 99), thread("retired-child", 98, { parentThreadId: "retired-desk" }),
    thread("later-desk", 97), thread("unassigned", 96),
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
