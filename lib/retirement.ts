import type { BotMetadata } from "../contract";

const printable = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

// A retired bot keeps its record, bindings and conversations, but takes no new
// work: no messages, no new conversations and no desk changes.
export function refuseRetired(bot: Pick<BotMetadata, "id" | "name" | "retiredAt">): void {
  if (!bot.retiredAt) return;
  throw new Error(`${printable(bot.name)} (${bot.id}) retired on ${bot.retiredAt.slice(0, 10)} and takes no messages, new conversations or desk changes. To restore it, run bb bots unretire ${bot.id}.`);
}
