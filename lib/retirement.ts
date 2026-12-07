import type { BotMetadata } from "../contract";
import { DESK_OVERRIDE_SETTING, DESK_SETTING } from "./desk";

const printable = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

type Retirable = Pick<BotMetadata, "id" | "name" | "retiredAt">;

function retiredMessage(bot: Pick<BotMetadata, "id" | "name">, retiredAt: string): string {
  return `${printable(bot.name)} (${bot.id}) retired on ${retiredAt.slice(0, 10)}. It takes no bb bots message to its desk, no new conversations and no desk changes. To restore it, run bb bots unretire ${bot.id}.`;
}

// A retired bot keeps its record, bindings and conversations, and every one of
// them, desk included, keeps receiving native messages. The plugin's own paths
// refuse new work: bb bots message to the desk, new conversations, desk changes.
export function refuseRetired(bot: Retirable): void {
  if (bot.retiredAt) throw new Error(retiredMessage(bot, bot.retiredAt));
}

// Key order is not a change: an editor round trip may rewrite the same object.
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
  item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item) ?? "undefined";

// Every settings write lands here. A retired bot keeps its desk model; other
// settings stay editable.
export function refuseRetiredDeskSettings(bot: Retirable, before: Record<string, unknown>, after: Record<string, unknown>): void {
  if (!bot.retiredAt) return;
  if ([DESK_SETTING, DESK_OVERRIDE_SETTING].some((key) => canonical(before[key]) !== canonical(after[key]))) refuseRetired(bot);
}

// Ordering selects a live bot's desk. Retirement freezes the saved pointer,
// including null or a desk that has since been archived.
export function reportedDeskId(bot: Pick<BotMetadata, "retiredAt" | "mainThreadId">, first: string | undefined) {
  return bot.retiredAt ? bot.mainThreadId : first ?? null;
}
