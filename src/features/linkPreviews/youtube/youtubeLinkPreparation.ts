import type { APIEmbed, Message } from "discord.js";
import type { YouTubeVideoCachePostMedia } from "../../youtube/youtubeVideoCacheService.js";
import { waitForNativeYouTubeEmbed } from "./youtubeNativeEmbedWait.js";
import type { YouTubeReplyTarget } from "./youtubePreviewSource.js";

// YouTube のカードを作る前の準備（動画の保存と、公式 Embed の待機）。

export type PreparedYouTubeExpansionItem = {
  target: YouTubeReplyTarget;
  nativeEmbed: APIEmbed | null;
  media?: YouTubeVideoCachePostMedia;
  /** 保存の完了を待たずに先出しするときの、保存中の動画 */
  pendingMedia?: Promise<YouTubeVideoCachePostMedia>;
};
export type PreparedYouTubeLinkExpansion = { items: PreparedYouTubeExpansionItem[] };

export async function prepareYouTubeLinkExpansion(
  message: Message,
  targets: readonly YouTubeReplyTarget[],
  deps: {
    production: boolean;
    /** 動画の保存を待たずに返す。結果は items の pendingMedia で受け取る */
    deferCache?: boolean;
    cache?: (target: YouTubeReplyTarget) => Promise<YouTubeVideoCachePostMedia>;
    waitForNative?: (target: YouTubeReplyTarget) => Promise<APIEmbed | null>;
  },
): Promise<PreparedYouTubeLinkExpansion> {
  const media = new Map<string, YouTubeVideoCachePostMedia>();
  const pendingMedia = new Map<string, Promise<YouTubeVideoCachePostMedia>>();
  const { cache } = deps;
  if (deps.production && cache && deps.deferCache) {
    let previous: Promise<unknown> = Promise.resolve();
    for (const target of targets) {
      if (target.kind !== "video" || !target.id) continue;
      const pending = previous.then(() => cache(target))
        .catch((): YouTubeVideoCachePostMedia => ({ mediaMode: "none", lastError: "cache_post_error" }));
      previous = pending;
      pendingMedia.set(target.canonicalUrl, pending);
    }
  } else if (deps.production && deps.cache) {
    for (const target of targets) {
      if (target.kind !== "video" || !target.id) continue;
      try { media.set(target.canonicalUrl, await deps.cache(target)); }
      catch { media.set(target.canonicalUrl, { mediaMode: "none", lastError: "cache_post_error" }); }
    }
  }
  const native = new Map<string, APIEmbed | null>();
  await Promise.all(targets.map(async (target) => native.set(target.canonicalUrl,
    await (deps.waitForNative?.(target) ?? waitForNativeYouTubeEmbed(message, target, targets.length === 1)))));
  return { items: targets.map((target) => ({ target, nativeEmbed: native.get(target.canonicalUrl) ?? null, ...(media.has(target.canonicalUrl) ? { media: media.get(target.canonicalUrl)! } : {}),
    ...(pendingMedia.has(target.canonicalUrl) ? { pendingMedia: pendingMedia.get(target.canonicalUrl)! } : {}) })) };
}
