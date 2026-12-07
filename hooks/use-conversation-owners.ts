import { useEffect, useMemo, useState } from "react";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { conversationOwners } from "../lib/conversations";
import { OWNER_BATCH_SIZE } from "../lib/thread-ownership";

type Binding = { threadId: string; botId: string };
type Lookup = (threadIds: string[]) => Promise<{ owners: { threadId: string; botId: string | null }[] }>;

export function useConversationOwners(threads: readonly PluginSidebarThread[], bindings: Binding[], ready: boolean, lookup: Lookup) {
  const local = useMemo(() => conversationOwners(threads, bindings), [threads, bindings]);
  // A new bots_list snapshot also invalidates ancestry outside the sidebar.
  const cache = useMemo(() => new Map<string, { boundary: string; botId: string | null }>(), [bindings]);
  // Titles, activity and sort order should never restart an owner lookup.
  const key = JSON.stringify([...local.missing].sort(([a], [b]) => a.localeCompare(b)));
  const boundaries = useMemo(() => new Map<string, string>(JSON.parse(key)), [key]);
  const [resolution, setResolution] = useState<{ cache: typeof cache; boundaries: typeof boundaries; owners: Map<string, string | null>; error: string | null }>();

  useEffect(() => {
    if (!ready) return;
    for (const [id, entry] of cache) {
      if (boundaries.get(id) !== entry.boundary) cache.delete(id);
    }
    if (!boundaries.size) { setResolution(undefined); return; }
    let current = true;
    async function load() {
      const owners = new Map([...cache].map(([id, entry]) => [id, entry.botId]));
      const ids = [...boundaries.keys()].filter(id => !owners.has(id));
      let error: string | null = null;
      setResolution({ cache, boundaries, owners: new Map(owners), error });
      for (let offset = 0; current && offset < ids.length; offset += OWNER_BATCH_SIZE) {
        try {
          const batch = await lookup(ids.slice(offset, offset + OWNER_BATCH_SIZE));
          if (!current) return;
          for (const { threadId, botId } of batch.owners) {
            cache.set(threadId, { boundary: boundaries.get(threadId)!, botId });
            owners.set(threadId, botId);
          }
        } catch (cause) {
          error = cause instanceof Error ? cause.message : String(cause);
        }
        if (current) setResolution({ cache, boundaries, owners: new Map(owners), error });
      }
    }
    void load();
    return () => { current = false; };
  }, [cache, boundaries, ready, lookup]);

  return useMemo(() => {
    const owners = new Map(local.owners);
    const pending = new Set(local.missing.keys());
    const current = resolution?.cache === cache && resolution.boundaries === boundaries ? resolution : null;
    for (const [id, botId] of current?.owners ?? []) {
      pending.delete(id);
      if (botId) owners.set(id, botId);
    }
    return { owners, pending, error: current?.error };
  }, [local, cache, boundaries, resolution]);
}
