import type { APIEmbed, Message, MessageCreateOptions } from "discord.js";
import type { YouTubeVideoCachePostMedia } from "../../youtube/youtubeVideoCacheService.js";
import type { PreviewDocumentTranslations } from "../shared/previewTranslationGate.js";
import type { ExpansionInitialReply } from "../shared/stagedPreview.js";
import { replaceYouTubePreviewMedia } from "./youtubeMediaAttachment.js";
import { nativeEmbedForTarget } from "./youtubeNativeEmbedWait.js";
import type { YouTubePreviewResult, YouTubeReplyTarget } from "./youtubePreviewSource.js";

// YouTube のカードを作る前の準備（動画の保存と、投稿に付いている公式 Embed の検出）。

export type PreparedYouTubeExpansionItem = {
  target: YouTubeReplyTarget;
  nativeEmbed: APIEmbed | null;
  media?: YouTubeVideoCachePostMedia;
  /** 保存の完了を待たずに先出しするときの、保存中の動画 */
  pendingMedia?: Promise<YouTubeVideoCachePostMedia>;
};
export type PreparedYouTubeLinkExpansion = { items: PreparedYouTubeExpansionItem[] };

export type YouTubeDraft = {
  payload?: MessageCreateOptions & { components: readonly unknown[] };
  preview?: YouTubePreviewResult;
  translations?: Promise<PreviewDocumentTranslations>;
  translationsSettled?: () => boolean;
  steamLinks: string[];
};

// 翻訳などの Promise が完了済みかを同期的に確認できるように包む。
export function trackSettlement<T>(promise: Promise<T>): { promise: Promise<T>; isSettled: () => boolean } {
  let settled = false;
  const tracked = promise.finally(() => {
    settled = true;
  });
  return { promise: tracked, isSettled: () => settled };
}

// 下書きカードを読み込んで先に送信し、見つかった Steam リンクを通知する。
export async function sendInitialYouTubeDrafts(
  message: Message,
  items: readonly PreparedYouTubeExpansionItem[],
  loadDraft: (item: PreparedYouTubeExpansionItem) => Promise<YouTubeDraft>,
  replyInitial: ExpansionInitialReply | undefined,
  onInitialSent?: (steamLinks: string[]) => void,
): Promise<YouTubeDraft[]> {
  if (!replyInitial) {
    return [];
  }
  // 先頭から順に読み込み、届いた下書きから順番に送る
  const drafts: YouTubeDraft[] = [];
  const loading = items.map((item) => loadDraft(item));
  for (const [index, pending] of loading.entries()) {
    const draft = await pending;
    drafts.push(draft);
    if (draft.payload) {
      await replyInitial(message, `youtube:${index}`, draft.payload);
    }
  }
  onInitialSent?.(drafts.flatMap((draft) => draft.steamLinks));
  return drafts;
}

// 動画の保存が翻訳より先に終わったとき、翻訳を待たずに下書きカードへ動画だけを即時反映する。
export async function updateDraftWithEarlyVideo(
  replyInitial: ExpansionInitialReply | undefined,
  message: Message,
  key: string,
  draftPayload: (MessageCreateOptions & { components: readonly unknown[] }) | undefined,
  media: YouTubeVideoCachePostMedia | undefined,
  isTranslationSettled: (() => boolean) | undefined,
): Promise<void> {
  if (!replyInitial || !draftPayload || isTranslationSettled?.()) {
    return;
  }
  if (media?.mediaMode !== "vps" || !media.mediaUrl) {
    return;
  }
  await replyInitial(message, key, {
    ...draftPayload,
    components: replaceYouTubePreviewMedia(draftPayload.components, media.mediaUrl),
  });
}

// 保存中の動画結果を待ち、翻訳より先に完了していれば下書きへ即時反映した item を返す。
export async function resolvePreparedYouTubeItem(
  message: Message,
  key: string,
  plannedItem: PreparedYouTubeExpansionItem,
  draft: YouTubeDraft | undefined,
  replyInitial: ExpansionInitialReply | undefined,
): Promise<PreparedYouTubeExpansionItem> {
  const pendingItemMedia = await plannedItem.pendingMedia;
  const item = pendingItemMedia ? { ...plannedItem, media: pendingItemMedia } : plannedItem;
  await updateDraftWithEarlyVideo(
    replyInitial,
    message,
    key,
    draft?.payload,
    item.media,
    draft?.translationsSettled,
  );
  return item;
}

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
    await (deps.waitForNative?.(target) ?? nativeEmbedForTarget(message, target, targets.length === 1)))));
  return { items: targets.map((target) => ({ target, nativeEmbed: native.get(target.canonicalUrl) ?? null, ...(media.has(target.canonicalUrl) ? { media: media.get(target.canonicalUrl)! } : {}),
    ...(pendingMedia.has(target.canonicalUrl) ? { pendingMedia: pendingMedia.get(target.canonicalUrl)! } : {}) })) };
}
