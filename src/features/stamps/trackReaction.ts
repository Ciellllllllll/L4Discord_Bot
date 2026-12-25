import type { Message, MessageReaction, PartialMessageReaction, User } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import {
  incrementStampUsage,
  incrementStampUsages,
  type StampUsageItem,
} from "./stampUsageStore.js";

// TrackReaction が使う依存。
type TrackReactionDeps = Pick<CoreDeps, "config" | "db" | "log" | "client">;

const CUSTOM_EMOJI_RE = /<a?:([A-Za-z0-9_]{2,32}):(\d{17,20})>/g;
const EMOJI_PART = String.raw`\p{Extended_Pictographic}(?:\p{Emoji_Modifier})?(?:\uFE0F|\uFE0E)?`;
const UNICODE_EMOJI_RE = new RegExp(
  String.raw`\p{Regional_Indicator}{2}|${EMOJI_PART}(?:\u200D${EMOJI_PART})*|\p{Emoji_Presentation}(?:\p{Emoji_Modifier})?`,
  "gu",
);

function countUsageItems(items: StampUsageItem[]): Array<StampUsageItem & { count: number }> {
  const byId = new Map<string, StampUsageItem & { count: number }>();

  for (const item of items) {
    const current = byId.get(item.id);
    if (current) {
      current.count += 1;
      current.name = item.name;
      continue;
    }
    byId.set(item.id, { ...item, count: 1 });
  }

  return [...byId.values()];
}

function extractEmojiUsageFromContent(content: string): StampUsageItem[] {
  const items: StampUsageItem[] = [];
  const customRanges: Array<[number, number]> = [];

  for (const match of content.matchAll(CUSTOM_EMOJI_RE)) {
    const raw = match[0];
    const name = match[1] ?? "?";
    const id = match[2];
    if (!id) continue;
    items.push({ id, name });
    customRanges.push([match.index ?? 0, (match.index ?? 0) + raw.length]);
  }

  for (const match of content.matchAll(UNICODE_EMOJI_RE)) {
    const raw = match[0];
    const index = match.index ?? 0;
    if (!raw || customRanges.some(([start, end]) => index >= start && index < end)) {
      continue;
    }
    items.push({ id: `u:${raw}`, name: raw });
  }

  return items;
}

function extractStickerUsageFromMessage(message: Message): StampUsageItem[] {
  return [...message.stickers.values()].map((sticker) => ({
    id: `s:${sticker.id}`,
    name: sticker.name || sticker.id,
  }));
}

export async function trackStampMessage(message: Message, ctx: TrackReactionDeps): Promise<void> {
  if (!message.guildId || message.author.bot) return;

  const items = countUsageItems([
    ...extractEmojiUsageFromContent(message.content ?? ""),
    ...extractStickerUsageFromMessage(message),
  ]);

  // メッセージ内の絵文字とスタンプを、1回の一括更新で記録する
  await incrementStampUsages(ctx, message.guildId, message.author.id, items);
}

export async function trackStampReaction(
  reaction: MessageReaction | PartialMessageReaction,
  user: User,
  ctx: TrackReactionDeps,
): Promise<void> {
  if (user.bot || !reaction.message.guildId) return;
  const guildId = reaction.message.guildId;
  const full = reaction.partial ? await reaction.fetch().catch(() => null) : reaction;
  if (!full) return;
  const emoji = full.emoji;
  const emojiId = emoji.id ?? `u:${emoji.name ?? "?"}`;
  const emojiName = emoji.name ?? "?";

  await incrementStampUsage(ctx, guildId, user.id, { id: emojiId, name: emojiName });
}
