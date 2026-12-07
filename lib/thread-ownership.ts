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
