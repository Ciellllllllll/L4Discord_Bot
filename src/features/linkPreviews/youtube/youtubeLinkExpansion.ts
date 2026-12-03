import type { ExpansionReply } from "../shared/linkExpansionTracker.js";
import {
  AttachmentBuilder,
  MessageFlags,
  type APIMessageTopLevelComponent,
  type Message,
  type MessageCreateOptions,
} from "discord.js";
import type { CoreDeps } from "../../../core/deps.js";
import type { AppConfig } from "../../../core/config.js";
import type { AiProviderRouter } from "../../ai/aiProviderRouter.js";
import { PostgresYouTubeVideoCacheRepository, YOUTUBE_GOOGLEVIDEO_PENDING_PREFIX, youtubeGoogleVideoPendingError } from "../../youtube/youtubeVideoCacheRepository.js";
import type {
  saveYouTubeVideoCacheReferenceForPost,
  YouTubeVideoCachePostMedia,
} from "../../youtube/youtubeVideoCacheService.js";
import {
  isGoogleVideoMediaUrl,
  resolveYouTubeVideoMedia,
  resolveYouTubeVideoMediaWithRetry,
} from "../../youtube/youtubeVideoMedia.js";
import type { PreviewDocument } from "../shared/previewDocument.js";
import { buildTranslatedPreview, type PreviewPipelineState } from "../shared/previewPipeline.js";
import { buildPreviewComponents } from "../shared/previewRenderer.js";
import type { PreparedYouTubeExpansionItem, PreparedYouTubeLinkExpansion } from "./youtubeLinkPreparation.js";
import { isRetryablePreview, isTransientPreviewFailure, markRetryablePreview } from "../shared/previewMediaDownload.js";
import type { ExpansionInitialReply } from "../shared/stagedPreview.js";
import { savePreviewTranslationState } from "../shared/previewStateRepository.js";
import {
  translatePreviewDocument,
  type PreviewDocumentTranslations,
} from "../shared/previewTranslationGate.js";
import {
  fetchYouTubePreview,
  getYouTubeNativeEmbedVideoUrl,
  nativeYouTubeEmbedToDocument,
  safeYouTubeHttpsUrl,
  youTubePreviewToDocument,
  type YouTubePreview,
  type YouTubePreviewResult,
  type YouTubeReplyTarget,
  type YouTubeSourceFetchOptions,
} from "./youtubePreviewSource.js";
import { extractSteamLinks } from "../steam/steamPreviewSource.js";
import { resolveSummaryDescription } from "./youtubeSummaryDescription.js";
import { addYouTubeMediaRefreshButton } from "./youtubeMediaRefresh.js";
import { DEFAULT_YOUTUBE_MEDIA_ATTACHMENT_MAX_BYTES, downloadYouTubeMediaAttachment, replaceYouTubePreviewMedia, YOUTUBE_MEDIA_ATTACHMENT_FILENAME } from "./youtubeMediaAttachment.js";

export { replaceYouTubePreviewMedia };
export { prepareYouTubeLinkExpansion } from "./youtubeLinkPreparation.js";
export type { PreparedYouTubeExpansionItem, PreparedYouTubeLinkExpansion };

type LoggerLike = { warn: (...args: unknown[]) => void };

export type YouTubePreviewPayload = {
  embeds: [];
  flags: MessageFlags.IsComponentsV2;
  components: APIMessageTopLevelComponent[];
  allowedMentions: { parse: []; repliedUser: false };
  files?: AttachmentBuilder[];
  previewState?: PreviewPipelineState;
  resolvedMedia?: ResolvedMedia;
  mediaResolutionError?: string;
  detectedSteamLinks?: string[];
};
export type YouTubeReplyPayload = MessageCreateOptions & {
  previewState?: PreviewPipelineState;
  detectedSteamLinks?: string[];
};

export type YouTubePreviewBuildOptions = YouTubeSourceFetchOptions & {
  /** 先に取得した動画の情報（対象が1件のときだけ渡す） */
  preview?: YouTubePreviewResult;
  attachmentSizeLimitBytes?: number;
  componentsOnly?: boolean;
  mediaResolver?: typeof resolveYouTubeVideoMedia;
  mediaUrlOverride?: string;
  mediaMode?: "vps" | "google" | "none";
  log?: { warn?: (...args: unknown[]) => void };
  config?: Pick<AppConfig, "DEEPSEEK_API_KEY"> & Partial<AppConfig>;
  aiRouter?: AiProviderRouter;
  guildId?: string;
  summaryDescription?: string;
  summaryTarget?: YouTubeReplyTarget;
  translate?: (document: PreviewDocument) => Promise<PreviewDocumentTranslations>;
};

export type YouTubePreviewPayloadOptions = {
  mediaUrl?: string;
  files?: AttachmentBuilder[];
  fallback?: boolean;
  mediaMode?: "vps" | "google" | "none";
  detectedSteamLinks?: string[];
  hideRefreshButton?: boolean;
};

const isGoogleVideoUrl = isGoogleVideoMediaUrl;

function safeMediaUrl(value: unknown): string | undefined {
  if (value === `attachment://${YOUTUBE_MEDIA_ATTACHMENT_FILENAME}`) return value;
  return safeYouTubeHttpsUrl(value);
}

function selectedMediaUrl(options: YouTubePreviewPayloadOptions): string | undefined {
  if (options.mediaMode === "none") return undefined;
  const media = safeMediaUrl(options.mediaUrl);
  if (!media) return undefined;
  if (options.mediaMode === "google") return media.startsWith("attachment://") ? media : undefined;
  return media;
}

function payloadFromDocument(
  document: PreviewDocument,
  translations: PreviewDocumentTranslations,
  options: YouTubePreviewPayloadOptions = {},
  state?: PreviewPipelineState,
): YouTubePreviewPayload {
  const components = buildPreviewComponents(document, translations);
  const mediaUrl = options.fallback ? selectedMediaUrl(options) : safeMediaUrl(options.mediaUrl);
  const replaced = mediaUrl !== undefined || options.fallback
    ? replaceYouTubePreviewMedia(components, mediaUrl, { fallback: options.fallback })
    : components;
  return {
    embeds: [], flags: MessageFlags.IsComponentsV2, components: options.hideRefreshButton ? replaced : addYouTubeMediaRefreshButton(replaced),
    allowedMentions: { parse: [], repliedUser: false },
    ...(options.files?.length && !options.fallback ? { files: options.files } : {}),
    ...(state ? { previewState: state } : {}),
    ...(options.detectedSteamLinks?.length ? { detectedSteamLinks: options.detectedSteamLinks } : {}),
  };
}

export function buildYouTubePreviewPayload(preview: YouTubePreview, options: YouTubePreviewPayloadOptions = {}): YouTubePreviewPayload {
  return payloadFromDocument(youTubePreviewToDocument(preview), { translations: {} }, options);
}

export function buildYouTubeFallbackReply(urls: readonly string[]): MessageCreateOptions {
  return { content: urls.join("\n"), allowedMentions: { parse: [], repliedUser: false } };
}

export function buildYouTubeComponentsOnlyFallbackPayload(url: string): YouTubePreviewPayload {
  return payloadFromDocument({
    version: 1, source: "youtube", url: safeYouTubeHttpsUrl(url) ?? "https://www.youtube.com", openLabel: "YouTubeで開く",
    blocks: [{ type: "text", id: "body", lines: [
      { parts: [{ text: "YouTube動画", strong: true }] },
      { parts: [{ text: "動画プレビューを取得できませんでした。ボタンからYouTubeで開けます。" }] },
    ] }],
  }, { translations: {} });
}

type ResolvedMedia = { mediaUrl: string; files?: AttachmentBuilder[]; sourceUrl?: string };
type MediaResolution = { media?: ResolvedMedia; failureReason?: string };
async function downloadAttachment(mediaUrl: string, options: YouTubePreviewBuildOptions): Promise<ResolvedMedia | undefined> {
  const attachment = await downloadYouTubeMediaAttachment(mediaUrl, {
    fetcher: options.fetcher,
    requestTimeoutMs: options.requestTimeoutMs,
    attachmentSizeLimitBytes: options.attachmentSizeLimitBytes ?? DEFAULT_YOUTUBE_MEDIA_ATTACHMENT_MAX_BYTES,
  });
  return attachment ? { ...attachment, sourceUrl: mediaUrl } : undefined;
}

async function resolveMedia(target: YouTubeReplyTarget, options: YouTubePreviewBuildOptions): Promise<MediaResolution> {
  if (target.kind !== "video") return {};
  const override = safeMediaUrl(options.mediaUrlOverride);
  if (override) return { media: { mediaUrl: override } };
  try {
    const resolved = await resolveYouTubeVideoMediaWithRetry(target.canonicalUrl, {
      timeoutMs: options.requestTimeoutMs, maxBytes: options.attachmentSizeLimitBytes,
    }, { resolver: options.mediaResolver });
    if (resolved.status !== "ok") return { failureReason: resolved.reason };
    const media = await downloadAttachment(resolved.mediaUrl, options);
    return media ? { media } : { failureReason: "attachment_unavailable" };
  } catch (error) {
    options.log?.warn?.({ error, url: target.canonicalUrl }, "youtube preview media resolver error");
    return { failureReason: "inner_tube_error" };
  }
}

async function translateDocument(document: PreviewDocument, options: YouTubePreviewBuildOptions): Promise<PreviewDocumentTranslations> {
  try {
    if (options.translate) return await options.translate(document);
    if (!options.config) return { translations: {} };
    return await translatePreviewDocument(document, {
      config: options.config, log: options.log as never, router: options.aiRouter, guildId: options.guildId,
      summaryDescription: await resolveSummaryDescription(document, options),
    });
  } catch (error) {
    options.log?.warn?.({ error }, "youtube preview translation skipped");
    return { translations: {} };
  }
}

async function buildDocumentPayload(
  document: PreviewDocument,
  options: YouTubePreviewBuildOptions,
  resolution: MediaResolution = {},
): Promise<YouTubePreviewPayload> {
  const built = await buildTranslatedPreview(document, { translate: async () => await translateDocument(document, options) });
  const override = options.mediaMode === "none" ? undefined : safeMediaUrl(options.mediaUrlOverride);
  const requestedMedia = options.mediaMode
    ? (options.mediaMode === "google" && override && !isGoogleVideoUrl(override)
      ? undefined
      : override ? { mediaUrl: override } : undefined)
    : resolution.media;
  let media = requestedMedia;
  let failureReason = resolution.failureReason;
  if (
    media
    && !media.files?.length
    && !media.mediaUrl.startsWith(`attachment://`)
    && (options.mediaMode === "google" || isGoogleVideoUrl(media.mediaUrl))
  ) {
    media = await downloadAttachment(media.mediaUrl, options);
    if (!media) failureReason ??= "attachment_unavailable";
  }
  const fallback = Boolean(options.mediaMode || failureReason || requestedMedia) && !media;
  const payload = payloadFromDocument(document, built.state?.translations ?? { translations: {} }, {
    mediaUrl: media?.mediaUrl,
    files: media?.files,
    ...(fallback ? { fallback: true } : {}),
  }, built.state);
  return {
    ...payload,
    ...(media ? { resolvedMedia: media } : {}),
    ...(failureReason ? { mediaResolutionError: failureReason } : {}),
  };
}

export async function buildYouTubeReplyPayloads(
  targets: readonly YouTubeReplyTarget[],
  options: YouTubePreviewBuildOptions = {},
): Promise<YouTubeReplyPayload[]> {
  return await Promise.all(targets.map(async (target) => {
    if (target.kind === "fallback") return options.componentsOnly
      ? buildYouTubeComponentsOnlyFallbackPayload(target.canonicalUrl)
      : buildYouTubeFallbackReply([target.canonicalUrl]);
    const result = options.preview ?? await fetchYouTubePreview(target, options);
    if (result.status !== "ok") {
      const fallback = options.componentsOnly
        ? buildYouTubeComponentsOnlyFallbackPayload(target.canonicalUrl)
        : buildYouTubeFallbackReply([target.canonicalUrl]);
      return isTransientPreviewFailure(result.reason) ? markRetryablePreview(fallback) : fallback;
    }
    const document = youTubePreviewToDocument(result.preview);
    const resolution = options.mediaMode || !["video", "oembed"].includes(result.preview.kind)
      ? {}
      : await resolveMedia(target, options);
    const payload = await buildDocumentPayload(document, { ...options, summaryDescription: result.preview.description }, resolution);
    return {
      ...payload,
      detectedSteamLinks: extractSteamLinks(result.preview.description ?? ""),
    };
  }));
}

export type SendYouTubeExpansionDeps = {
  replyExpansion?: ExpansionReply;
  replyInitial?: ExpansionInitialReply;
  /** 先出しが済んだ時点で、見つかった Steam リンクを渡す */
  onInitialSent?: (steamLinks: string[]) => void;
  db: CoreDeps["db"];
  mainPgPool?: CoreDeps["mainPgPool"];
  config: AppConfig;
  log: LoggerLike;
  aiRouter?: AiProviderRouter;
  translate?: (document: PreviewDocument) => Promise<PreviewDocumentTranslations>;
  buildReplyPayloads?: typeof buildYouTubeReplyPayloads;
  mediaResolver?: YouTubePreviewBuildOptions["mediaResolver"];
  fetcher?: YouTubePreviewBuildOptions["fetcher"];
  attachmentSizeLimitBytes?: number;
  saveState?: typeof savePreviewTranslationState;
  saveReference?: typeof saveYouTubeVideoCacheReferenceForPost;
  cacheReferenceRepo?: PostgresYouTubeVideoCacheRepository;
  createCacheReferenceRepo?: () => PostgresYouTubeVideoCacheRepository;
};

type YouTubeDraft = {
  payload?: YouTubePreviewPayload;
  preview?: YouTubePreviewResult;
  translations?: Promise<PreviewDocumentTranslations>;
  steamLinks: string[];
};

/** 動画を待たずに出すカードを作り、翻訳を始める。完成形の書き込みと競合しないよう「動画を再取得」は完成まで付けない。 */
async function loadYouTubeDraft(
  message: Message,
  item: PreparedYouTubeExpansionItem,
  deps: SendYouTubeExpansionDeps,
): Promise<YouTubeDraft> {
  try {
    const options: YouTubePreviewBuildOptions = {
      apiKey: deps.config.YOUTUBE_DATA_API_KEY, requestTimeoutMs: deps.config.YOUTUBE_REQUEST_TIMEOUT_MS,
      config: deps.config, aiRouter: deps.aiRouter, guildId: message.guildId ?? deps.config.GUILD_ID,
      log: deps.log, translate: deps.translate, ...(item.nativeEmbed ? { summaryTarget: item.target } : {}),
      ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
    };
    const draft = (document: PreviewDocument, description: string, preview?: YouTubePreviewResult): YouTubeDraft => ({
      payload: payloadFromDocument(document, { translations: {} }, { hideRefreshButton: true }),
      ...(preview ? { preview } : {}),
      translations: translateDocument(document, { ...options, summaryDescription: description }),
      steamLinks: extractSteamLinks(description),
    });
    if (item.nativeEmbed) {
      return draft(nativeYouTubeEmbedToDocument(item.nativeEmbed, item.target.canonicalUrl), item.nativeEmbed.description ?? "");
    }
    if (item.target.kind === "fallback") return { steamLinks: [] };
    const preview = await fetchYouTubePreview(item.target, options);
    if (preview.status !== "ok") return { preview, steamLinks: [] };
    return draft(youTubePreviewToDocument(preview.preview), preview.preview.description ?? "", preview);
  } catch (error) {
    deps.log.warn({ error }, "youtube preview draft failed");
    return { steamLinks: [] };
  }
}

export async function sendYouTubeLinkExpansion(
  message: Message,
  plan: PreparedYouTubeLinkExpansion,
  deps: SendYouTubeExpansionDeps,
): Promise<string[]> {
  const detectedSteamLinks: string[] = [];
  const { replyInitial } = deps;
  const drafts = replyInitial
    ? await Promise.all(plan.items.map((item) => loadYouTubeDraft(message, item, deps)))
    : [];
  if (replyInitial) {
    for (const [index, draft] of drafts.entries()) {
      if (draft.payload) await replyInitial(message, `youtube:${index}`, draft.payload);
    }
    deps.onInitialSent?.(drafts.flatMap((draft) => draft.steamLinks));
  }
  for (const [index, plannedItem] of plan.items.entries()) {
    try {
      const draft = drafts[index];
      const pendingItemMedia = await plannedItem.pendingMedia;
      const item = pendingItemMedia ? { ...plannedItem, media: pendingItemMedia } : plannedItem;
      const draftTranslations = draft?.translations;
      const translate = draftTranslations ? () => draftTranslations : deps.translate;
      const useNative = item.nativeEmbed !== null;
      const usableCachedMedia = item.media?.mediaMode === "vps" || item.media?.mediaMode === "google"
        ? item.media
        : undefined;
      let finalFallbackMedia: ResolvedMedia | undefined;
      let finalFallbackReason: string | undefined;
      let finalFallbackAttempted = false;
      const resolveFinalFallback = async (): Promise<ResolvedMedia | undefined> => {
        if (finalFallbackAttempted) return finalFallbackMedia;
        finalFallbackAttempted = true;
        const resolution = await resolveMedia(item.target, {
          requestTimeoutMs: deps.config.YOUTUBE_REQUEST_TIMEOUT_MS,
          attachmentSizeLimitBytes: deps.attachmentSizeLimitBytes,
          log: deps.log,
          ...(deps.mediaResolver ? { mediaResolver: deps.mediaResolver } : {}),
          ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
        });
        finalFallbackMedia = resolution.media;
        finalFallbackReason = resolution.failureReason;
        return finalFallbackMedia;
      };
      let payload: YouTubePreviewPayload;
      // 取得失敗の代替表示は、追跡中の展開では定期確認で作り直す。
      let retry = false;
      if (item.media?.mediaMode === "none" && item.media.lastError?.startsWith(YOUTUBE_GOOGLEVIDEO_PENDING_PREFIX)) {
        finalFallbackAttempted = true;
        finalFallbackReason = item.media.lastError.slice(YOUTUBE_GOOGLEVIDEO_PENDING_PREFIX.length);
      }
      if (useNative) {
        const preferredMediaUrl = usableCachedMedia?.mediaUrl ?? getYouTubeNativeEmbedVideoUrl(item.nativeEmbed!);
        const selectedResolution: MediaResolution = preferredMediaUrl
          ? { media: { mediaUrl: preferredMediaUrl } }
          : finalFallbackAttempted
            ? { failureReason: finalFallbackReason }
            : await resolveFinalFallback().then((media) => media ? { media } : { failureReason: finalFallbackReason });
        payload = await buildDocumentPayload(nativeYouTubeEmbedToDocument(item.nativeEmbed!, item.target.canonicalUrl), {
          config: deps.config, aiRouter: deps.aiRouter, guildId: message.guildId ?? deps.config.GUILD_ID,
          log: deps.log, translate, apiKey: deps.config.YOUTUBE_DATA_API_KEY, summaryTarget: item.target,
          attachmentSizeLimitBytes: deps.attachmentSizeLimitBytes,
          ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
          ...(usableCachedMedia ? { mediaMode: usableCachedMedia.mediaMode, mediaUrlOverride: usableCachedMedia.mediaUrl } : {}),
        }, selectedResolution);
        payload = {
          ...payload,
          detectedSteamLinks: extractSteamLinks(item.nativeEmbed?.description ?? ""),
        };
      } else {
        const [built] = await (deps.buildReplyPayloads ?? buildYouTubeReplyPayloads)([item.target], {
          apiKey: deps.config.YOUTUBE_DATA_API_KEY, requestTimeoutMs: deps.config.YOUTUBE_REQUEST_TIMEOUT_MS,
          componentsOnly: true,
          attachmentSizeLimitBytes: deps.attachmentSizeLimitBytes,
          config: deps.config, aiRouter: deps.aiRouter, guildId: message.guildId ?? deps.config.GUILD_ID,
          log: deps.log, translate,
          ...(draft?.preview ? { preview: draft.preview } : {}),
          ...(deps.mediaResolver ? { mediaResolver: deps.mediaResolver } : {}),
          ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
          ...(usableCachedMedia
            ? { mediaMode: usableCachedMedia.mediaMode, mediaUrlOverride: usableCachedMedia.mediaUrl }
            : finalFallbackAttempted ? { mediaMode: "none" as const } : {}),
        });
        retry = built !== undefined && isRetryablePreview(built);
        payload = built && (built as { flags?: number }).flags === MessageFlags.IsComponentsV2
          ? built as YouTubePreviewPayload
          : buildYouTubeComponentsOnlyFallbackPayload(item.target.canonicalUrl);
      }
      if (!payload.resolvedMedia && usableCachedMedia?.mediaMode === "vps") {
        // 動画の情報を取れなかったカードでも、Bot が保存した動画に置き換える
        const media = { mediaUrl: usableCachedMedia.mediaUrl! };
        const { mediaResolutionError: _mediaError, ...payloadWithoutError } = payload;
        payload = { ...payloadWithoutError, components: replaceYouTubePreviewMedia(payload.components, media.mediaUrl), files: [], resolvedMedia: media };
      }
      if (
        item.target.kind === "video"
        && !finalFallbackAttempted
        && (!payload.resolvedMedia || Boolean(payload.mediaResolutionError))
      ) {
        const resolvedMedia = await resolveFinalFallback();
        if (resolvedMedia) {
          const { mediaResolutionError: _mediaError, ...payloadWithoutError } = payload;
          payload = {
            ...payloadWithoutError,
            components: replaceYouTubePreviewMedia(payload.components, resolvedMedia.mediaUrl),
            files: resolvedMedia.files ?? [],
            resolvedMedia,
          };
        } else if (payload.mediaResolutionError) {
          payload = {
            ...payload,
            components: replaceYouTubePreviewMedia(payload.components, undefined, { fallback: true }),
            files: [],
          };
        }
      }
      const previewState = payload.previewState;
      detectedSteamLinks.push(...(payload.detectedSteamLinks ?? []));
      const payloadResolvedMedia = payload.resolvedMedia;
      if (payload.mediaResolutionError) {
        finalFallbackAttempted = true;
        finalFallbackReason = payload.mediaResolutionError;
      }
      let pendingMedia: YouTubeVideoCachePostMedia | undefined = finalFallbackReason
        ? { mediaMode: "none", lastError: youtubeGoogleVideoPendingError(finalFallbackReason) }
        : undefined;
      const {
        previewState: _state,
        resolvedMedia: _resolvedMedia,
        mediaResolutionError: _mediaError,
        detectedSteamLinks: _detectedSteamLinks,
        ...baseSendPayload
      } = payload;
      const sendPayload = pendingMedia
        ? { ...baseSendPayload, components: replaceYouTubePreviewMedia(baseSendPayload.components, undefined, { fallback: true }), files: [] }
        : baseSendPayload;
      let reply;
      const send = (payload: MessageCreateOptions) => deps.replyExpansion?.(message, `youtube:${index}`, payload, undefined, { retry }) ?? message.reply(payload);
      try { reply = await send(sendPayload); }
      catch (error) {
        if (!useNative) throw error;
        deps.log.warn({ error }, "youtube preview reply error; retrying without native media");
        const retryMedia = usableCachedMedia?.mediaMode === "vps"
          ? undefined
          : await resolveFinalFallback();
        reply = await send({
          ...sendPayload,
          components: replaceYouTubePreviewMedia(
            sendPayload.components,
            retryMedia?.mediaUrl,
            { fallback: !retryMedia },
          ),
          files: retryMedia?.files ?? [],
        });
        if (!retryMedia) {
          pendingMedia = { mediaMode: "none", lastError: youtubeGoogleVideoPendingError(finalFallbackReason ?? "discord_send_error") };
        }
      }
      if (previewState && message.guildId) {
        try {
          await (deps.saveState ?? savePreviewTranslationState)(deps.db, {
            version: 1, messageId: reply.id, guildId: message.guildId, channelId: message.channelId,
            sourceUrl: previewState.document.url, ...previewState,
          });
        } catch (error) { deps.log.warn({ error, messageId: reply.id }, "youtube preview state save failed"); }
      }
      if ((item.media || pendingMedia) && item.target.kind === "video" && item.target.id) {
        try {
          if (!deps.saveReference) throw new Error("youtube cache reference saver is not configured");
          const resolvedDisplayMedia = finalFallbackMedia ?? payloadResolvedMedia;
          const displayedMedia: YouTubeVideoCachePostMedia = pendingMedia ?? usableCachedMedia ?? (resolvedDisplayMedia?.sourceUrl && isGoogleVideoUrl(resolvedDisplayMedia.sourceUrl)
            ? { mediaMode: "google", mediaUrl: resolvedDisplayMedia.sourceUrl, lastError: null }
            : item.media!);
          const repo = deps.cacheReferenceRepo
            ?? deps.createCacheReferenceRepo?.()
            ?? new PostgresYouTubeVideoCacheRepository(deps.mainPgPool!);
          await deps.saveReference(deps as never, repo, {
            guildId: message.guildId ?? deps.config.GUILD_ID, channelId: message.channelId,
          }, { videoId: item.target.id, videoUrl: item.target.canonicalUrl }, { message: reply as never, media: displayedMedia });
        } catch (error) { deps.log.warn({ error, messageId: reply.id }, "youtube video cache reference save failed"); }
      }
    } catch (error) { deps.log.warn({ error }, "youtube preview reply error"); }
  }
  return detectedSteamLinks;
}
