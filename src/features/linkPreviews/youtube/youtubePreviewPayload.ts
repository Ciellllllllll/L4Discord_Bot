import {
  AttachmentBuilder,
  MessageFlags,
  type APIMessageTopLevelComponent,
  type MessageCreateOptions,
} from "discord.js";
import type { AppConfig } from "../../../core/config.js";
import type { AiProviderRouter } from "../../ai/aiProviderRouter.js";
import {
  isGoogleVideoMediaUrl,
  resolveYouTubeVideoMedia,
  resolveYouTubeVideoMediaWithRetry,
} from "../../youtube/youtubeVideoMedia.js";
import type { PreviewDocument } from "../shared/previewDocument.js";
import { isTransientPreviewFailure, markRetryablePreview } from "../shared/previewMediaDownload.js";
import { buildTranslatedPreview, type PreviewPipelineState } from "../shared/previewPipeline.js";
import { buildPreviewComponents } from "../shared/previewRenderer.js";
import {
  translatePreviewDocument,
  type PreviewDocumentTranslations,
} from "../shared/previewTranslationGate.js";
import { extractSteamLinks } from "../steam/steamPreviewSource.js";
import {
  DEFAULT_YOUTUBE_MEDIA_ATTACHMENT_MAX_BYTES,
  downloadYouTubeMediaAttachment,
  replaceYouTubePreviewMedia,
  YOUTUBE_MEDIA_ATTACHMENT_FILENAME,
} from "./youtubeMediaAttachment.js";
import { addYouTubeMediaRefreshButton } from "./youtubeMediaRefresh.js";
import {
  fetchYouTubePreview,
  safeYouTubeHttpsUrl,
  youTubePreviewToDocument,
  type YouTubePreviewResult,
  type YouTubeReplyTarget,
  type YouTubeSourceFetchOptions,
} from "./youtubePreviewSource.js";
import { resolveSummaryDescription } from "./youtubeSummaryDescription.js";

// YouTube 展開カードのペイロード組み立てと動画メディアの解決を行う。

export type ResolvedMedia = { mediaUrl: string; files?: AttachmentBuilder[]; sourceUrl?: string };

export type MediaResolution = { media?: ResolvedMedia; failureReason?: string };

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
  if (value === `attachment://${YOUTUBE_MEDIA_ATTACHMENT_FILENAME}`) {
    return value;
  }
  return safeYouTubeHttpsUrl(value);
}

function selectedMediaUrl(options: YouTubePreviewPayloadOptions): string | undefined {
  if (options.mediaMode === "none") {
    return undefined;
  }
  const media = safeMediaUrl(options.mediaUrl);
  if (!media) {
    return undefined;
  }
  if (options.mediaMode === "google") {
    return media.startsWith("attachment://") ? media : undefined;
  }
  return media;
}

// プレビュードキュメントと翻訳結果から Components V2 のペイロードを組み立てる。
export function payloadFromDocument(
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
    embeds: [],
    flags: MessageFlags.IsComponentsV2,
    components: options.hideRefreshButton ? replaced : addYouTubeMediaRefreshButton(replaced),
    allowedMentions: { parse: [], repliedUser: false },
    ...(options.files?.length && !options.fallback ? { files: options.files } : {}),
    ...(state ? { previewState: state } : {}),
    ...(options.detectedSteamLinks?.length ? { detectedSteamLinks: options.detectedSteamLinks } : {}),
  };
}

// 取得できなかった URL をそのまま返す最小限の返信ペイロードを作る。
export function buildYouTubeFallbackReply(urls: readonly string[]): MessageCreateOptions {
  return { content: urls.join("\n"), allowedMentions: { parse: [], repliedUser: false } };
}

// プレビュー取得に失敗した動画向けの Components V2 代替カードを作る。
export function buildYouTubeComponentsOnlyFallbackPayload(url: string): YouTubePreviewPayload {
  return payloadFromDocument({
    version: 1,
    source: "youtube",
    url: safeYouTubeHttpsUrl(url) ?? "https://www.youtube.com",
    openLabel: "YouTubeで開く",
    blocks: [{
      type: "text",
      id: "body",
      lines: [
        { parts: [{ text: "YouTube動画", strong: true }] },
        { parts: [{ text: "動画プレビューを取得できませんでした。ボタンからYouTubeで開けます。" }] },
      ],
    }],
  }, { translations: {} });
}

async function downloadAttachment(
  mediaUrl: string,
  options: YouTubePreviewBuildOptions,
): Promise<ResolvedMedia | undefined> {
  const attachment = await downloadYouTubeMediaAttachment(mediaUrl, {
    fetcher: options.fetcher,
    requestTimeoutMs: options.requestTimeoutMs,
    attachmentSizeLimitBytes:
      options.attachmentSizeLimitBytes ?? DEFAULT_YOUTUBE_MEDIA_ATTACHMENT_MAX_BYTES,
  });
  return attachment ? { ...attachment, sourceUrl: mediaUrl } : undefined;
}

// 対象動画の再生用メディア URL を解決し、必要なら添付ファイルとして取得する。
export async function resolveMedia(
  target: YouTubeReplyTarget,
  options: YouTubePreviewBuildOptions,
): Promise<MediaResolution> {
  if (target.kind !== "video") {
    return {};
  }
  const override = safeMediaUrl(options.mediaUrlOverride);
  if (override) {
    return { media: { mediaUrl: override } };
  }
  try {
    const resolved = await resolveYouTubeVideoMediaWithRetry(target.canonicalUrl, {
      timeoutMs: options.requestTimeoutMs,
      maxBytes: options.attachmentSizeLimitBytes,
    }, { resolver: options.mediaResolver });
    if (resolved.status !== "ok") {
      return { failureReason: resolved.reason };
    }
    const media = await downloadAttachment(resolved.mediaUrl, options);
    return media ? { media } : { failureReason: "attachment_unavailable" };
  } catch (error) {
    options.log?.warn?.({ error, url: target.canonicalUrl }, "youtube preview media resolver error");
    return { failureReason: "inner_tube_error" };
  }
}

// ドキュメントの翻訳を実行し、失敗した場合は未翻訳のまま返す。
export async function translateDocument(
  document: PreviewDocument,
  options: YouTubePreviewBuildOptions,
): Promise<PreviewDocumentTranslations> {
  try {
    if (options.translate) {
      return await options.translate(document);
    }
    if (!options.config) {
      return { translations: {} };
    }
    return await translatePreviewDocument(document, {
      config: options.config,
      log: options.log as never,
      router: options.aiRouter,
      guildId: options.guildId,
      summaryDescription: await resolveSummaryDescription(document, options),
    });
  } catch (error) {
    options.log?.warn?.({ error }, "youtube preview translation skipped");
    return { translations: {} };
  }
}

// 翻訳とメディア解決の結果を統合して YouTube プレビューカードのペイロードを作る。
export async function buildDocumentPayload(
  document: PreviewDocument,
  options: YouTubePreviewBuildOptions,
  resolution: MediaResolution = {},
): Promise<YouTubePreviewPayload> {
  const built = await buildTranslatedPreview(document, {
    translate: async () => await translateDocument(document, options),
  });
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
    && !media.mediaUrl.startsWith("attachment://")
    && (options.mediaMode === "google" || isGoogleVideoUrl(media.mediaUrl))
  ) {
    media = await downloadAttachment(media.mediaUrl, options);
    if (!media) {
      failureReason ??= "attachment_unavailable";
    }
  }
  const fallback = Boolean(options.mediaMode || failureReason || requestedMedia) && !media;
  const payload = payloadFromDocument(
    document,
    built.state?.translations ?? { translations: {} },
    {
      mediaUrl: media?.mediaUrl,
      files: media?.files,
      ...(fallback ? { fallback: true } : {}),
    },
    built.state,
  );
  return {
    ...payload,
    ...(media ? { resolvedMedia: media } : {}),
    ...(failureReason ? { mediaResolutionError: failureReason } : {}),
  };
}

// 複数の YouTube 対象 URL から返信用のプレビューペイロード一覧を構築する。
export async function buildYouTubeReplyPayloads(
  targets: readonly YouTubeReplyTarget[],
  options: YouTubePreviewBuildOptions = {},
): Promise<YouTubeReplyPayload[]> {
  return await Promise.all(targets.map(async (target) => {
    if (target.kind === "fallback") {
      return options.componentsOnly
        ? buildYouTubeComponentsOnlyFallbackPayload(target.canonicalUrl)
        : buildYouTubeFallbackReply([target.canonicalUrl]);
    }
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
    const payload = await buildDocumentPayload(
      document,
      { ...options, summaryDescription: result.preview.description },
      resolution,
    );
    return {
      ...payload,
      detectedSteamLinks: extractSteamLinks(result.preview.description ?? ""),
    };
  }));
}
