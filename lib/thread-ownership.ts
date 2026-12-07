export const OWNER_BATCH_SIZE = 64;

export interface OwnershipThread {
  id: string;
  parentThreadId: string | null;
  sourceThreadId?: string | null;
}

export function threadOwnership(
  threadId: string,
  binding: (id: string) => string | null | undefined,
  thread: (id: string) => OwnershipThread | undefined,
): { botId: string | null } | { missing: string } {
  const visited = new Set<string>();
  let id: string | null = threadId;
  while (id && !visited.has(id)) {
    const botId = binding(id);
    if (botId) return { botId };
    const row = thread(id);
    if (!row) return { missing: id };
    visited.add(id);
    // BB can supply both links on a fork. Prefer a bound parent, then a
    // directly bound source, before walking the parent chain.
    if (row.parentThreadId && row.sourceThreadId) {
      const inherited = binding(row.parentThreadId) ?? binding(row.sourceThreadId);
      if (inherited) return { botId: inherited };
    }
    id = row.parentThreadId ?? row.sourceThreadId ?? null;
  }
  return { botId: null };
}

// Load only the missing suffix on each host read. Resolve once more from the
// original row before returning, so a binding acquired during a read wins.
export async function loadThreadOwner(
  threadId: string,
  binding: (id: string) => string | null | undefined,
  rows: Map<string, OwnershipThread>,
  load: (id: string) => Promise<OwnershipThread>,
): Promise<string | null> {
  const resolve = (id: string) => threadOwnership(id, binding, key => rows.get(key));
  let result = resolve(threadId);
  while ("missing" in result) {
    const row = await load(result.missing);
    rows.set(row.id, row);
    result = resolve(row.id);
    if ("botId" in result) result = resolve(threadId);
  }
  return result.botId;
}
