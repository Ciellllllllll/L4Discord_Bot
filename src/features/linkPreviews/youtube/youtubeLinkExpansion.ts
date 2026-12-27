import type { Message } from "discord.js";
import type { PreviewDocument } from "../shared/previewDocument.js";
import { extractSteamLinks } from "../steam/steamPreviewSource.js";
import {
  applyFallbackMediaToCard,
  buildInitialCardPayload,
  createFallbackMediaTracker,
  getUsableCachedMedia,
  saveYouTubeExpansionResult,
  sendYouTubeExpansionCard,
  type SendYouTubeExpansionDeps,
} from "./youtubeExpansionDelivery.js";
import {
  resolvePreparedYouTubeItem,
  sendInitialYouTubeDrafts,
  trackSettlement,
  type PreparedYouTubeExpansionItem,
  type PreparedYouTubeLinkExpansion,
  type YouTubeDraft,
} from "./youtubeLinkPreparation.js";
import { replaceYouTubePreviewMedia } from "./youtubeMediaAttachment.js";
import {
  buildYouTubeComponentsOnlyFallbackPayload,
  buildYouTubeFallbackReply,
  buildYouTubeReplyPayloads,
  payloadFromDocument,
  translateDocument,
  type YouTubePreviewBuildOptions,
  type YouTubePreviewPayload,
  type YouTubePreviewPayloadOptions,
  type YouTubeReplyPayload,
} from "./youtubePreviewPayload.js";
import {
  fetchYouTubePreview,
  nativeYouTubeEmbedToDocument,
  youTubePreviewToDocument,
  type YouTubePreviewResult,
} from "./youtubePreviewSource.js";

export { replaceYouTubePreviewMedia };
export { prepareYouTubeLinkExpansion } from "./youtubeLinkPreparation.js";
export type { PreparedYouTubeExpansionItem, PreparedYouTubeLinkExpansion };
export {
  buildYouTubeComponentsOnlyFallbackPayload,
  buildYouTubeFallbackReply,
  buildYouTubeReplyPayloads,
};
export type {
  SendYouTubeExpansionDeps,
  YouTubePreviewBuildOptions,
  YouTubePreviewPayload,
  YouTubePreviewPayloadOptions,
  YouTubeReplyPayload,
};

/** 動画を待たずに出すカードを作り、翻訳を始める。完成形の書き込みと競合しないよう「動画を再取得」は完成まで付けない。 */
async function loadYouTubeDraft(
  message: Message,
  item: PreparedYouTubeExpansionItem,
  deps: SendYouTubeExpansionDeps,
): Promise<YouTubeDraft> {
  try {
    const options: YouTubePreviewBuildOptions = {
      apiKey: deps.config.YOUTUBE_DATA_API_KEY,
      requestTimeoutMs: deps.config.YOUTUBE_REQUEST_TIMEOUT_MS,
      config: deps.config,
      aiRouter: deps.aiRouter,
      guildId: message.guildId ?? deps.config.GUILD_ID,
      log: deps.log,
      translate: deps.translate,
      ...(item.nativeEmbed ? { summaryTarget: item.target } : {}),
      ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
    };
    const draft = (
      document: PreviewDocument,
      description: string,
      preview?: YouTubePreviewResult,
    ): YouTubeDraft => {
      const tracked = trackSettlement(
        translateDocument(document, { ...options, summaryDescription: description }),
      );
      return {
        payload: payloadFromDocument(document, { translations: {} }, { hideRefreshButton: true }),
        ...(preview ? { preview } : {}),
        translations: tracked.promise,
        translationsSettled: tracked.isSettled,
        steamLinks: extractSteamLinks(description),
      };
    };
    if (item.nativeEmbed) {
      return draft(
        nativeYouTubeEmbedToDocument(item.nativeEmbed, item.target.canonicalUrl),
        item.nativeEmbed.description ?? "",
      );
    }
    if (item.target.kind === "fallback") {
      return { steamLinks: [] };
    }
    const preview = await fetchYouTubePreview(item.target, options);
    if (preview.status !== "ok") {
      return { preview, steamLinks: [] };
    }
    return draft(youTubePreviewToDocument(preview.preview), preview.preview.description ?? "", preview);
  } catch (error) {
    deps.log.warn({ error }, "youtube preview draft failed");
    return { steamLinks: [] };
  }
}

// 準備済みの YouTube リンク一覧を下書き先出しし、1件ずつ組み立て・送信・保存する。
export async function sendYouTubeLinkExpansion(
  message: Message,
  plan: PreparedYouTubeLinkExpansion,
  deps: SendYouTubeExpansionDeps,
): Promise<string[]> {
  const detectedSteamLinks: string[] = [];
  const { replyInitial } = deps;
  const drafts = await sendInitialYouTubeDrafts(
    message,
    plan.items,
    (item) => loadYouTubeDraft(message, item, deps),
    replyInitial,
    deps.onInitialSent,
  );
  for (const [index, plannedItem] of plan.items.entries()) {
    try {
      const key = `youtube:${index}`;
      const draft = drafts[index];

      // 準備済みアイテムと代替動画の取得状態を確定する
      const item = await resolvePreparedYouTubeItem(message, key, plannedItem, draft, replyInitial);
      const usableCachedMedia = getUsableCachedMedia(item.media);
      const fallback = createFallbackMediaTracker(item, deps);

      // カードを組み立て、必要ならキャッシュや代替動画を適用する
      const initialCard = await buildInitialCardPayload(
        message,
        item,
        draft,
        usableCachedMedia,
        fallback,
        deps,
      );
      const payload = await applyFallbackMediaToCard(
        initialCard.payload,
        item,
        usableCachedMedia,
        fallback,
      );

      // 送信前に Steam リンクを積み、Discord へ送信する（公式 Embed のみ失敗時に再送）
      detectedSteamLinks.push(...(payload.detectedSteamLinks ?? []));
      const { reply, pendingMedia } = await sendYouTubeExpansionCard(
        message,
        key,
        { payload, retry: initialCard.retry },
        { useNative: item.nativeEmbed !== null, usableCachedMedia, fallback },
        deps,
      );

      // 翻訳状態と動画参照を DB に保存する
      await saveYouTubeExpansionResult(
        message,
        reply,
        item,
        {
          previewState: payload.previewState,
          payloadResolvedMedia: payload.resolvedMedia,
          usableCachedMedia,
          pendingMedia,
          fallbackState: fallback.getState(),
        },
        deps,
      );
    } catch (error) {
      deps.log.warn({ error }, "youtube preview reply error");
    }
  }
  return detectedSteamLinks;
}
