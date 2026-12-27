import { MessageFlags, type Message, type MessageCreateOptions } from "discord.js";
import type { AppConfig } from "../../../core/config.js";
import type { CoreDeps } from "../../../core/deps.js";
import type { AiProviderRouter } from "../../ai/aiProviderRouter.js";
import {
  PostgresYouTubeVideoCacheRepository,
  YOUTUBE_GOOGLEVIDEO_PENDING_PREFIX,
  youtubeGoogleVideoPendingError,
} from "../../youtube/youtubeVideoCacheRepository.js";
import type {
  saveYouTubeVideoCacheReferenceForPost,
  YouTubeVideoCachePostMedia,
} from "../../youtube/youtubeVideoCacheService.js";
import { isGoogleVideoMediaUrl } from "../../youtube/youtubeVideoMedia.js";
import type { ExpansionReply } from "../shared/linkExpansionTracker.js";
import type { PreviewDocument } from "../shared/previewDocument.js";
import { isRetryablePreview } from "../shared/previewMediaDownload.js";
import type { PreviewPipelineState } from "../shared/previewPipeline.js";
import { savePreviewTranslationState } from "../shared/previewStateRepository.js";
import type { PreviewDocumentTranslations } from "../shared/previewTranslationGate.js";
import type { ExpansionInitialReply } from "../shared/stagedPreview.js";
import { extractSteamLinks } from "../steam/steamPreviewSource.js";
import type { PreparedYouTubeExpansionItem, YouTubeDraft } from "./youtubeLinkPreparation.js";
import { replaceYouTubePreviewMedia } from "./youtubeMediaAttachment.js";
import {
  buildDocumentPayload,
  buildYouTubeComponentsOnlyFallbackPayload,
  buildYouTubeReplyPayloads,
  resolveMedia,
  type MediaResolution,
  type ResolvedMedia,
  type YouTubePreviewBuildOptions,
  type YouTubePreviewPayload,
} from "./youtubePreviewPayload.js";
import {
  getYouTubeNativeEmbedVideoUrl,
  nativeYouTubeEmbedToDocument,
} from "./youtubePreviewSource.js";

// YouTube 展開カード1件分の代替動画管理・カード組み立て・送信と再送・DB保存を担う。

type LoggerLike = { warn: (...args: unknown[]) => void };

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

export type FallbackMediaState =
  | { status: "unattempted" }
  | { status: "resolved"; media: ResolvedMedia }
  | { status: "failed"; reason?: string };

export type FallbackMediaTracker = {
  getState: () => FallbackMediaState;
  isAttempted: () => boolean;
  resolve: () => Promise<ResolvedMedia | undefined>;
  recordFailure: (reason: string) => void;
};

export type InitialCardResult = { payload: YouTubePreviewPayload; retry: boolean };

export type SendCardResult = { reply: Message; pendingMedia?: YouTubeVideoCachePostMedia };

export type SaveExpansionResultInput = {
  previewState?: PreviewPipelineState;
  payloadResolvedMedia?: ResolvedMedia;
  usableCachedMedia?: YouTubeVideoCachePostMedia;
  pendingMedia?: YouTubeVideoCachePostMedia;
  fallbackState: FallbackMediaState;
};

// キャッシュ済みの動画情報から、そのまま表示に使える vps / google のみを取り出す。
export function getUsableCachedMedia(
  media: YouTubeVideoCachePostMedia | undefined,
): YouTubeVideoCachePostMedia | undefined {
  if (media?.mediaMode === "vps" || media?.mediaMode === "google") {
    return media;
  }
  return undefined;
}

function getFallbackFailureReason(state: FallbackMediaState): string | undefined {
  return state.status === "failed" ? state.reason : undefined;
}

function getFallbackResolvedMedia(state: FallbackMediaState): ResolvedMedia | undefined {
  return state.status === "resolved" ? state.media : undefined;
}

// 1投稿につき最大1回だけ代替動画を取得し、未試行・取得済み・失敗と理由を1か所で管理する。
export function createFallbackMediaTracker(
  item: PreparedYouTubeExpansionItem,
  deps: SendYouTubeExpansionDeps,
): FallbackMediaTracker {
  let state: FallbackMediaState =
    item.media?.mediaMode === "none"
    && item.media.lastError?.startsWith(YOUTUBE_GOOGLEVIDEO_PENDING_PREFIX)
      ? {
        status: "failed",
        reason: item.media.lastError.slice(YOUTUBE_GOOGLEVIDEO_PENDING_PREFIX.length),
      }
      : { status: "unattempted" };

  return {
    getState: () => state,
    isAttempted: () => state.status !== "unattempted",
    resolve: async () => {
      if (state.status === "resolved") {
        return state.media;
      }
      if (state.status === "failed") {
        return undefined;
      }
      const resolution = await resolveMedia(item.target, {
        requestTimeoutMs: deps.config.YOUTUBE_REQUEST_TIMEOUT_MS,
        attachmentSizeLimitBytes: deps.attachmentSizeLimitBytes,
        log: deps.log,
        ...(deps.mediaResolver ? { mediaResolver: deps.mediaResolver } : {}),
        ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
      });
      if (resolution.media) {
        state = { status: "resolved", media: resolution.media };
        return resolution.media;
      }
      state = { status: "failed", reason: resolution.failureReason };
      return undefined;
    },
    recordFailure: (reason: string) => {
      state = { status: "failed", reason };
    },
  };
}

// Discord の公式 Embed または YouTube API から、展開カードの初期ペイロードを組み立てる。
export async function buildInitialCardPayload(
  message: Message,
  item: PreparedYouTubeExpansionItem,
  draft: YouTubeDraft | undefined,
  usableCachedMedia: YouTubeVideoCachePostMedia | undefined,
  fallback: FallbackMediaTracker,
  deps: SendYouTubeExpansionDeps,
): Promise<InitialCardResult> {
  const draftTranslations = draft?.translations;
  const translate = draftTranslations ? () => draftTranslations : deps.translate;
  const baseOptions: YouTubePreviewBuildOptions = {
    apiKey: deps.config.YOUTUBE_DATA_API_KEY,
    attachmentSizeLimitBytes: deps.attachmentSizeLimitBytes,
    config: deps.config,
    aiRouter: deps.aiRouter,
    guildId: message.guildId ?? deps.config.GUILD_ID,
    log: deps.log,
    translate,
    ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
  };

  if (item.nativeEmbed !== null) {
    // 公式 Embed がある場合はキャッシュ動画 → 公式動画 → 代替動画の優先順位で選ぶ
    const preferredMediaUrl =
      usableCachedMedia?.mediaUrl ?? getYouTubeNativeEmbedVideoUrl(item.nativeEmbed);
    let selectedResolution: MediaResolution;
    if (preferredMediaUrl) {
      selectedResolution = { media: { mediaUrl: preferredMediaUrl } };
    } else if (fallback.isAttempted()) {
      selectedResolution = { failureReason: getFallbackFailureReason(fallback.getState()) };
    } else {
      const resolvedMedia = await fallback.resolve();
      selectedResolution = resolvedMedia
        ? { media: resolvedMedia }
        : { failureReason: getFallbackFailureReason(fallback.getState()) };
    }

    const payload = await buildDocumentPayload(
      nativeYouTubeEmbedToDocument(item.nativeEmbed, item.target.canonicalUrl),
      {
        ...baseOptions,
        summaryTarget: item.target,
        ...(usableCachedMedia
          ? { mediaMode: usableCachedMedia.mediaMode, mediaUrlOverride: usableCachedMedia.mediaUrl }
          : {}),
      },
      selectedResolution,
    );
    return {
      payload: {
        ...payload,
        detectedSteamLinks: extractSteamLinks(item.nativeEmbed.description ?? ""),
      },
      retry: false,
    };
  }

  // 公式 Embed がない場合は API 経由で組み立て、取得失敗時は追跡用の再試行フラグを残す
  const [built] = await (deps.buildReplyPayloads ?? buildYouTubeReplyPayloads)([item.target], {
    ...baseOptions,
    requestTimeoutMs: deps.config.YOUTUBE_REQUEST_TIMEOUT_MS,
    componentsOnly: true,
    ...(draft?.preview ? { preview: draft.preview } : {}),
    ...(deps.mediaResolver ? { mediaResolver: deps.mediaResolver } : {}),
    ...(usableCachedMedia
      ? { mediaMode: usableCachedMedia.mediaMode, mediaUrlOverride: usableCachedMedia.mediaUrl }
      : fallback.isAttempted() ? { mediaMode: "none" as const } : {}),
  });
  const retry = built !== undefined && isRetryablePreview(built);
  const payload = built && (built as { flags?: number }).flags === MessageFlags.IsComponentsV2
    ? built as YouTubePreviewPayload
    : buildYouTubeComponentsOnlyFallbackPayload(item.target.canonicalUrl);
  return { payload, retry };
}

// 組み立てたカードに対し、VPS キャッシュや未試行の代替動画を差し込み、失敗理由を記録する。
export async function applyFallbackMediaToCard(
  initialPayload: YouTubePreviewPayload,
  item: PreparedYouTubeExpansionItem,
  usableCachedMedia: YouTubeVideoCachePostMedia | undefined,
  fallback: FallbackMediaTracker,
): Promise<YouTubePreviewPayload> {
  let payload = initialPayload;

  // 動画の情報を取れなかったカードでも、Bot が保存した動画があれば差し替える
  if (!payload.resolvedMedia && usableCachedMedia?.mediaMode === "vps") {
    const media = { mediaUrl: usableCachedMedia.mediaUrl! };
    const { mediaResolutionError: _mediaError, ...payloadWithoutError } = payload;
    payload = {
      ...payloadWithoutError,
      components: replaceYouTubePreviewMedia(payload.components, media.mediaUrl),
      files: [],
      resolvedMedia: media,
    };
  }

  // 動画が未解決またはエラー付きで、まだ代替取得を試していない場合だけ1回試す
  if (
    item.target.kind === "video"
    && !fallback.isAttempted()
    && (!payload.resolvedMedia || Boolean(payload.mediaResolutionError))
  ) {
    const resolvedMedia = await fallback.resolve();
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

  // ペイロードに残った取得失敗理由は、試行済みの失敗状態として記録する
  if (payload.mediaResolutionError) {
    fallback.recordFailure(payload.mediaResolutionError);
  }
  return payload;
}

// 送信用のペイロードを整えて Discord へ送り、公式 Embed 由来で失敗したときだけ代替動画で再送する。
export async function sendYouTubeExpansionCard(
  message: Message,
  key: string,
  card: InitialCardResult,
  options: {
    useNative: boolean;
    usableCachedMedia?: YouTubeVideoCachePostMedia;
    fallback: FallbackMediaTracker;
  },
  deps: SendYouTubeExpansionDeps,
): Promise<SendCardResult> {
  const failureReason = getFallbackFailureReason(options.fallback.getState());
  let pendingMedia: YouTubeVideoCachePostMedia | undefined = failureReason
    ? { mediaMode: "none", lastError: youtubeGoogleVideoPendingError(failureReason) }
    : undefined;

  // 送信に不要なメタデータを除き、代替待ちのときは添付と動画表示を外す
  const {
    previewState: _state,
    resolvedMedia: _resolvedMedia,
    mediaResolutionError: _mediaError,
    detectedSteamLinks: _detectedSteamLinks,
    ...baseSendPayload
  } = card.payload;
  const sendPayload = pendingMedia
    ? {
      ...baseSendPayload,
      components: replaceYouTubePreviewMedia(baseSendPayload.components, undefined, { fallback: true }),
      files: [],
    }
    : baseSendPayload;
  const send = (replyPayload: MessageCreateOptions) =>
    deps.replyExpansion?.(message, key, replyPayload, undefined, { retry: card.retry })
    ?? message.reply(replyPayload);

  try {
    const reply = await send(sendPayload);
    return { reply, pendingMedia };
  } catch (error) {
    if (!options.useNative) {
      throw error;
    }
    deps.log.warn({ error }, "youtube preview reply error; retrying without native media");
    const retryMedia = options.usableCachedMedia?.mediaMode === "vps"
      ? undefined
      : await options.fallback.resolve();
    const reply = await send({
      ...sendPayload,
      components: replaceYouTubePreviewMedia(
        sendPayload.components,
        retryMedia?.mediaUrl,
        { fallback: !retryMedia },
      ),
      files: retryMedia?.files ?? [],
    });
    if (!retryMedia) {
      const retryFailureReason =
        getFallbackFailureReason(options.fallback.getState()) ?? "discord_send_error";
      pendingMedia = {
        mediaMode: "none",
        lastError: youtubeGoogleVideoPendingError(retryFailureReason),
      };
    }
    return { reply, pendingMedia };
  }
}

// 送信済みの展開カードについて、翻訳状態と動画キャッシュ参照を DB へ保存する（失敗は警告のみ）。
export async function saveYouTubeExpansionResult(
  message: Message,
  reply: Message,
  item: PreparedYouTubeExpansionItem,
  input: SaveExpansionResultInput,
  deps: SendYouTubeExpansionDeps,
): Promise<void> {
  // 翻訳状態の保存
  if (input.previewState && message.guildId) {
    try {
      await (deps.saveState ?? savePreviewTranslationState)(deps.db, {
        version: 1,
        messageId: reply.id,
        guildId: message.guildId,
        channelId: message.channelId,
        sourceUrl: input.previewState.document.url,
        ...input.previewState,
      });
    } catch (error) {
      deps.log.warn({ error, messageId: reply.id }, "youtube preview state save failed");
    }
  }

  // 動画キャッシュ参照の保存
  if ((item.media || input.pendingMedia) && item.target.kind === "video" && item.target.id) {
    try {
      if (!deps.saveReference) {
        throw new Error("youtube cache reference saver is not configured");
      }
      const resolvedDisplayMedia =
        getFallbackResolvedMedia(input.fallbackState) ?? input.payloadResolvedMedia;
      const displayedMedia: YouTubeVideoCachePostMedia =
        input.pendingMedia
        ?? input.usableCachedMedia
        ?? (resolvedDisplayMedia?.sourceUrl && isGoogleVideoMediaUrl(resolvedDisplayMedia.sourceUrl)
          ? { mediaMode: "google", mediaUrl: resolvedDisplayMedia.sourceUrl, lastError: null }
          : item.media!);
      const repo = deps.cacheReferenceRepo
        ?? deps.createCacheReferenceRepo?.()
        ?? new PostgresYouTubeVideoCacheRepository(deps.mainPgPool!);
      await deps.saveReference(
        deps as never,
        repo,
        { guildId: message.guildId ?? deps.config.GUILD_ID, channelId: message.channelId },
        { videoId: item.target.id, videoUrl: item.target.canonicalUrl },
        { message: reply as never, media: displayedMedia },
      );
    } catch (error) {
      deps.log.warn({ error, messageId: reply.id }, "youtube video cache reference save failed");
    }
  }
}
