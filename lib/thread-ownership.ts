// Sidebar timestamps and BB thread response timestamps are epoch milliseconds.
// Configuration is synchronous and omits createdAt. An unknown time is safe
// to inherit only if the candidate bot has no retirement history.
export interface RetirementInterval { botId: string; start: number; end: number | null }
export interface OwnershipThread {
  id: string;
  parentThreadId: string | null;
  sourceThreadId?: string | null;
  createdAt?: number;
}

export type ThreadLineage = Required<OwnershipThread>;

function canInherit(botId: string, createdAt: number | undefined, intervals: readonly RetirementInterval[]) {
  return !intervals.some(({ botId: retired, start, end }) =>
    retired === botId && (createdAt === undefined || (createdAt >= start && (end === null || createdAt <= end))));
}

export function threadOwnership(
  threadId: string,
  binding: (id: string) => string | null | undefined,
  thread: (id: string) => OwnershipThread | undefined,
  intervals: readonly RetirementInterval[],
  projectDefault?: { botId: string; assignedAt: number },
): { botId: string | null } | { missing: string } {
  const path = new Map<string, OwnershipThread>();
  let id: string | null = threadId;
  while (id && !path.has(id)) {
    const botId = binding(id);
    if (botId) {
      for (const row of path.values()) if (!canInherit(botId, row.createdAt, intervals)) return { botId: null };
      return { botId };
    }
    const row = thread(id);
    if (!row) return { missing: id };
    path.set(id, row);
    id = row.parentThreadId ?? row.sourceThreadId ?? null;
    // Project ownership is a fallback only for the new root itself. A claim
    // and thread creation in the same millisecond cannot be ordered reliably.
    if (!id && row.id === threadId && projectDefault && row.createdAt !== undefined &&
        row.createdAt > projectDefault.assignedAt && canInherit(projectDefault.botId, row.createdAt, intervals)) {
      return { botId: projectDefault.botId };
    }
  }
  return { botId: null };
}
