import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BotMetadata } from "../contract";
import type { BotStore } from "./bot-store";
import { conversationRoots, orderConversations } from "./conversation-order";
import { threadOwnership, type ThreadLineage } from "./thread-ownership";

type ListedThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

export async function liveThreads(bb: BbPluginApi, includeHidden: boolean) {
  const rows: ListedThread[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = await bb.sdk.threads.list({ archived: false, includeHidden, offset, limit: 100 });
    rows.push(...page.filter(row => !row.archivedAt && !row.deletedAt));
    if (page.length < 100) return rows;
  }
}

// Bulk readers use one binding/interval snapshot, including for ancestors
// outside the live listing (for example an archived fork source).
export async function listedOwners(bb: BbPluginApi, store: BotStore, threads: readonly ThreadLineage[], observe?: (row: ThreadLineage) => void) {
  const rows = new Map(threads.map(row => [row.id, row]));
  const direct = new Map(store.bindings().map(row => [row.threadId, row.botId]));
  const intervals = store.retirementIntervals();
  const owners = new Map<string, string>();
  for (const thread of threads) {
    let result = threadOwnership(thread.id, id => direct.get(id), id => rows.get(id), intervals);
    while ("missing" in result) {
      const ancestor = await bb.sdk.threads.get({ threadId: result.missing });
      rows.set(ancestor.id, ancestor);
      observe?.(ancestor);
      result = threadOwnership(thread.id, id => direct.get(id), id => rows.get(id), intervals);
    }
    if (result.botId) owners.set(thread.id, result.botId);
  }
  return owners;
}

export async function listBotConversations(bb: BbPluginApi, store: BotStore, bot: BotMetadata) {
  const threads = await liveThreads(bb, false);
  const owners = await listedOwners(bb, store, threads);
  const rows = orderConversations(threads.filter(row => row.visibility !== "hidden" && owners.get(row.id) === bot.id), bot.threadOrder);
  return { rows, roots: conversationRoots(rows) };
}
