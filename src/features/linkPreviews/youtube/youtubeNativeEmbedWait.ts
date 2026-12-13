import {
  type APIEmbed,
  type Message,
} from "discord.js";
import { parseYouTubeUrl, type YouTubeReplyTarget } from "./youtubePreviewSource.js";

// YouTube のネイティブ埋め込みの検出。カードを早く出すため、Discord が埋め込みを付けるのは待たない。

export function toApiEmbed(value: unknown): APIEmbed | null {
  if (!value || typeof value !== "object") return null;
  const toJSON = (value as { toJSON?: () => unknown }).toJSON;
  const json = typeof toJSON === "function" ? toJSON.call(value) : value;
  return json && typeof json === "object" ? json as APIEmbed : null;
}

// 投稿に既に付いている、対象の動画のネイティブ埋め込みを返す。無ければ null。
export function nativeEmbedForTarget(message: Message, target: YouTubeReplyTarget, allowUrlless: boolean): APIEmbed | null {
  for (const raw of message.embeds ?? []) {
    const embed = toApiEmbed(raw);
    if (!embed) continue;
    const parsed = embed.url ? parseYouTubeUrl(embed.url) : null;
    if (parsed?.canonicalUrl === target.canonicalUrl || (allowUrlless && !embed.url && embed.type === "video")) return embed;
  }
  return null;
}
