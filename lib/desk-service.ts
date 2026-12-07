import { listedOwners, liveThreads } from "./bot-conversations";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { BotMetadata } from "../contract";
import type { BotStore } from "./bot-store";
import { nextTimestamp } from "./bot-store";
import type { BotStartRequest } from "./handoff";
import { conversationRoots, orderConversations } from "./conversation-order";
import { ownedConversationProjectId } from "./worktree-launch";
import { refuseRetired, reportedDeskId } from "./retirement";
import { deskHandover, deskSettings, deskSettingsChange, deskStartRequest, deskTitle, effectiveDesk, type DeskModel, type DeskOverride, type DeskSource, type LiveChild } from "./desk";

type ListedThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
type Settings = BotMetadata["settings"];

export type DeskReplaceRequest = { botIds: string[]; desk?: DeskModel | null | undefined; until?: string | null | undefined; skipThreadId?: string | undefined };
export type DeskReplaceResult = {
  botId: string; oldDeskId: string | null; newDeskId: string | null; moved: string[]; automationsRetargeted: string[];
  /** Automations that still point at the old desk and must be retargeted by hand. */
  automationsPending?: string[]; skipped?: string; error?: string;
};
export type DeskStatus = {
  botId: string; name: string; deskId: string | null; deskTitle: string | null;
  providerId: string | null; model: string | null; reasoningLevel: string | null; contextTokens: number | null; liveChildren: number;
  desk: DeskModel | null; deskOverride: DeskOverride | null; effective: DeskModel | null; effectiveSource: DeskSource;
};

export interface DeskDeps {
  bb: BbPluginApi; store: BotStore;
  requireOwner(threadId: string, botId: string, message: string): Promise<void>;
  restoreParent(threadId: string, attempted: string, previous: string | null): Promise<void>;
  prepare(botId: string): Promise<BotMetadata>;
  personalProjectId(): Promise<string>;
  /** Runs a whole per-bot replacement under the lock retirement takes. */
  exclusive<T>(botId: string, operation: () => Promise<T>): Promise<T>;
  /** Starts the new desk; the caller already holds exclusive(botId). */
  start(botId: string, request: BotStartRequest, title: string): Promise<{ threadId: string }>;
  changeSettings(botId: string, set: Settings, unset: string[]): Promise<void>;
  publish(): void;
}

const AUTOMATIONS_PLUGIN_ID = "automations";
const automationSchema = z.looseObject({
  id: z.string(), projectId: z.string(), name: z.string(),
  execution: z.looseObject({ mode: z.string(), targetThreadId: z.string().optional(), env: z.record(z.string(), z.string()).optional() }).optional(),
});
const overviewSchema = z.looseObject({ automations: z.array(z.looseObject({ automation: automationSchema })) });
const scriptSchema = z.looseObject({
  execution: z.looseObject({
    mode: z.literal("script"), script: z.string().min(1), interpreter: z.string().optional(), timeoutMs: z.number(),
    env: z.record(z.string(), z.string()).optional(), workingDirectory: z.json(),
  }),
});

export function createDeskService({ bb, store, prepare, personalProjectId, exclusive, start, changeSettings, publish, requireOwner, restoreParent }: DeskDeps) {
  async function desksByBot(threads: readonly ListedThread[]) {
    const owners = await listedOwners(bb, store, threads);
    const rows = new Map<string, ListedThread[]>();
    for (const thread of threads) {
      if (thread.visibility === "hidden") continue;
      const owner = owners.get(thread.id);
      if (owner) rows.set(owner, [...(rows.get(owner) ?? []), thread]);
    }
    return new Map(store.list().map((bot) => [bot.id, conversationRoots(orderConversations(rows.get(bot.id) ?? [], bot.threadOrder))[0] ?? null]));
  }
  function children(threads: readonly ListedThread[], parentId: string): LiveChild[] {
    return threads.filter((thread) => thread.parentThreadId === parentId).map((thread) => ({ id: thread.id, title: thread.title ?? thread.titleFallback, status: thread.status }));
  }
  async function runningModel(threadId: string) {
    const options = await bb.sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null);
    return options ? { model: options.model, reasoningLevel: options.reasoningLevel, serviceTier: options.serviceTier } : null;
  }

  // A desk on project defaults: check-ins follow whatever the new desk runs.
  async function runningDesk(threadId: string): Promise<DeskModel | null> {
    const options = await runningModel(threadId);
    if (!options) return null;
    const { providerId } = await bb.sdk.threads.get({ threadId });
    return { providerId, model: options.model, reasoningLevel: options.reasoningLevel, ...(options.serviceTier ? { serviceTier: options.serviceTier } : {}) };
  }

  async function status(): Promise<DeskStatus[]> {
    const threads = await liveThreads(bb, true);
    const desks = await desksByBot(threads);
    const byId = new Map(threads.map(thread => [thread.id, thread]));
    return Promise.all(store.list().map(async (bot) => {
      const deskId = reportedDeskId(bot, desks.get(bot.id)?.id);
      const desk = deskId ? byId.get(deskId) : null;
      const effective = effectiveDesk(bot);
      const base = { botId: bot.id, name: bot.name, ...deskSettings(bot.settings), effective: effective.model, effectiveSource: effective.source };
      if (!desk) return { ...base, deskId, deskTitle: null, providerId: null, model: null, reasoningLevel: null, contextTokens: null, liveChildren: deskId ? children(threads, deskId).length : 0 };
      const [running, context] = await Promise.all([runningModel(desk.id), bb.sdk.threads.context({ threadId: desk.id }).catch(() => null)]);
      return {
        ...base, deskId: desk.id, deskTitle: desk.title ?? desk.titleFallback, providerId: desk.providerId,
        model: running?.model ?? context?.usage?.snapshot?.model ?? null, reasoningLevel: running?.reasoningLevel ?? null,
        contextTokens: context?.usage?.usedTokens ?? null, liveChildren: children(threads, desk.id).length,
      };
    }));
  }

  // Check-ins re-prompt the desk, so they follow it to the new thread and run
  // on its model; watchers carry the desk in their environment.
  async function retargetAutomations(oldDeskId: string, newDeskId: string, model: DeskModel | null): Promise<{ retargeted: string[]; pending: string[] }> {
    const call = <T>(method: string, input: unknown, outputSchema: z.ZodType<T>) => bb.sdk.plugins.callRpc({ pluginId: AUTOMATIONS_PLUGIN_ID, method, input: input as never, outputSchema });
    let automations: z.infer<typeof automationSchema>[];
    try {
      automations = (await call("automations_overview", null, overviewSchema)).automations.map((entry) => entry.automation);
    } catch (error) {
      return { retargeted: [], pending: [`every automation that targets ${oldDeskId} (could not list automations: ${error instanceof Error ? error.message : String(error)})`] };
    }
    const retargeted: string[] = [], pending: string[] = [];
    for (const automation of automations) {
      const execution = automation.execution;
      const agent = execution?.mode === "agent" && execution.targetThreadId === oldDeskId;
      const script = execution?.mode === "script" && Object.values(execution.env ?? {}).includes(oldDeskId);
      if (!agent && !script) continue;
      const key = { projectId: automation.projectId, automationId: automation.id };
      try {
        if (agent) {
          await call("automations_update", { ...key, agent: {
            target: { type: "target-thread", threadId: newDeskId },
            ...(model ? { providerId: model.providerId, model: model.model, reasoningLevel: model.reasoningLevel, serviceTier: model.serviceTier ?? null } : {}),
          } }, z.unknown());
        } else {
          const { execution: current } = await call("automations_get", key, scriptSchema);
          const env = Object.fromEntries(Object.entries(current.env ?? {}).map(([name, value]) => [name, value === oldDeskId ? newDeskId : value]));
          await call("automations_update", { ...key, execution: {
            mode: "script", script: current.script, timeoutMs: current.timeoutMs, env, workingDirectory: current.workingDirectory,
            ...(current.interpreter ? { interpreter: current.interpreter } : {}),
          } }, z.unknown());
        }
        retargeted.push(automation.name);
      } catch (error) {
        pending.push(`${automation.name} (${automation.id}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { retargeted, pending };
  }

  async function newDeskProject(bot: BotMetadata, personal: string, oldProjectId: string | null) {
    if (oldProjectId) return oldProjectId;
    const legacyHomes = new Set(store.list().map((entry) => entry.legacyHomeProjectId));
    const projects = (await bb.sdk.projects.list()).filter((project) => project.kind === "standard" && !legacyHomes.has(project.id));
    return ownedConversationProjectId({ bot, projects, owners: store.projectOwners(), personalProjectId: personal, main: null }) ?? personal;
  }

  async function replaceExclusive(botId: string, request: DeskReplaceRequest, now: number): Promise<DeskReplaceResult> {
    const result: DeskReplaceResult = { botId, oldDeskId: null, newDeskId: null, moved: [], automationsRetargeted: [] };
    try {
      // A retirement that landed while an earlier bot was replaced: refuse
      // before any desk or model change.
      refuseRetired(store.require(botId));
      const threads = await liveThreads(bb, true);
      const old = (await desksByBot(threads)).get(botId) ?? null;
      result.oldDeskId = old?.id ?? null;
      const checkOld = async () => {
        if (old) await requireOwner(old.id, botId, "The selected desk changed bots. Refresh before replacing it.");
      };
      await checkOld();
      const change = deskSettingsChange(request.desk, request.until, now);
      if (change) await changeSettings(botId, change.set, change.unset);
      if (old && old.id === request.skipThreadId) return { ...result, skipped: "This desk is the conversation asking for the replacement; replace it from another conversation." };
      const bot = await prepare(botId);
      const { model } = effectiveDesk(bot, now);
      const personal = await personalProjectId();
      const live = old ? children(threads, old.id) : [];
      const projectId = await newDeskProject(bot, personal, old?.projectId ?? null);
      const input = [{ type: "text" as const, text: deskHandover(old?.id ?? null, live), mentions: [] }];
      await checkOld();
      const created = await start(botId, deskStartRequest(bot, model, projectId, personal, input), deskTitle(bot.name));
      result.newDeskId = created.threadId;
      // Archiving a thread archives its children: move live work first.
      if (old) {
        await checkOld();
        // Use the live children after the handover, which may have taken
        // long enough for native moves to change the list.
        for (const { id } of await liveThreads(bb, true, old.id)) {
          const child = await bb.sdk.threads.get({ threadId: id });
          if (child.parentThreadId !== old.id || child.archivedAt || child.deletedAt) continue;
          await checkOld();
          await requireOwner(created.threadId, botId, "The new desk changed bots during replacement.");
          const quiet = await bb.sdk.threads.update({ threadId: id, parentNotifications: "stuck" });
          if (quiet.parentThreadId !== old.id) continue;
          await bb.sdk.threads.update({ threadId: id, parentThreadId: created.threadId });
          try {
            await checkOld();
            await requireOwner(created.threadId, botId, "The new desk changed bots during replacement.");
          } catch (error) {
            await restoreParent(id, created.threadId, old.id);
            throw error;
          }
          result.moved.push(id);
        }
        if ((await bb.sdk.threads.list({ parentThreadId: old.id, archived: false, includeHidden: true, limit: 1 })).length) {
          throw new Error("The old desk acquired another live child. It is still open.");
        }
        await checkOld();
        const { archivedThreadIds } = await bb.sdk.threads.archive({ threadId: old.id });
        try {
          await checkOld();
          if (archivedThreadIds.some(id => id !== old.id)) throw new Error("A live child arrived during archive. Desk replacement stopped.");
        } catch (error) {
          // BB reports the exact threads changed by this cascading archive.
          // Restore only those rows, including any child that arrived late.
          const failures: string[] = [];
          for (const id of archivedThreadIds) {
            try { await bb.sdk.threads.unarchive({ threadId: id }); }
            catch { failures.push(id); }
          }
          if (failures.length) throw new Error(`${error instanceof Error ? error.message : error} Could not restore: ${failures.join(", ")}`);
          throw error;
        }
      }
      store.mutate(botId, (latest) => ({
        ...latest, mainThreadId: created.threadId,
        threadOrder: [created.threadId, ...(latest.threadOrder ?? []).filter((id) => id !== created.threadId && id !== old?.id)],
        updatedAt: nextTimestamp(latest.updatedAt),
      }));
      publish();
      if (old) {
        const automations = await retargetAutomations(old.id, created.threadId, model ?? await runningDesk(created.threadId));
        result.automationsRetargeted = automations.retargeted;
        if (automations.pending.length) result.automationsPending = automations.pending;
      }
      return result;
    } catch (error) {
      return { ...result, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function replace(request: DeskReplaceRequest): Promise<DeskReplaceResult[]> {
    const botIds = [...new Set(request.botIds)];
    // A retired bot keeps its desk and desk model as they are.
    for (const botId of botIds) refuseRetired(store.require(botId));
    const now = Date.now();
    // Validate the request once, before any bot changes.
    deskSettingsChange(request.desk, request.until, now);
    const results: DeskReplaceResult[] = [];
    // Sequential: each replacement spawns, moves and archives threads.
    for (const botId of botIds) results.push(await exclusive(botId, () => replaceExclusive(botId, request, now)));
    return results;
  }

  return { status, replace };
}
export type DeskService = ReturnType<typeof createDeskService>;
