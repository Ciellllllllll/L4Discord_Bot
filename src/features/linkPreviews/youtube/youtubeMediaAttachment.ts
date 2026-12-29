import { replacePreviewMedia } from "../../../core/previewMedia.js";
import { readResponseArrayBufferWithLimit } from "../../../core/http/fetchWithLimits.js";
import { AttachmentBuilder, type APIMessageTopLevelComponent } from "discord.js";
import { downloadYouTubeVideoViaWorker } from "../../youtube/mediaWorkerClient.js";
import { cancelBody } from "../shared/previewMediaDownload.js";
import { safeYouTubeHttpsUrl } from "./youtubePreviewSource.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_YOUTUBE_MEDIA_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
const BOOST_TIER_2_YOUTUBE_MEDIA_ATTACHMENT_MAX_BYTES = 50 * 1000 * 1000;
const BOOST_TIER_3_YOUTUBE_MEDIA_ATTACHMENT_MAX_BYTES = 100 * 1000 * 1000;
export const YOUTUBE_MEDIA_ATTACHMENT_FILENAME = "youtube-preview.mp4";

export function youtubeAttachmentSizeLimitForPremiumTier(premiumTier: number | undefined): number {
  if (premiumTier === 3) return BOOST_TIER_3_YOUTUBE_MEDIA_ATTACHMENT_MAX_BYTES;
  if (premiumTier === 2) return BOOST_TIER_2_YOUTUBE_MEDIA_ATTACHMENT_MAX_BYTES;
  return DEFAULT_YOUTUBE_MEDIA_ATTACHMENT_MAX_BYTES;
}

export type YouTubeMediaAttachmentOptions = {
  attachmentSizeLimitBytes?: number;
  requestTimeoutMs?: number;
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>;
};

export type YouTubeMediaAttachment = {
  mediaUrl: `attachment://${typeof YOUTUBE_MEDIA_ATTACHMENT_FILENAME}`;
  files: AttachmentBuilder[];
};

// テストで fetcher を差し替えたときは、これまでどおりメディア URL を直接取得する。
// 本番の取得は media-worker に委譲し、Bot から外部の動画 URL へ直接アクセスしない。
async function downloadWithFetcher(
  url: string,
  fetcher: (url: string, init?: RequestInit) => Promise<Response>,
  maxBytes: number,
  timeoutMs: number,
): Promise<Buffer | undefined> {
  let response: Response | undefined;
  try {
    response = await fetcher(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: "video/mp4,video/*;q=0.9,*/*;q=0.1" },
    });
    if (!response.ok) {
      return undefined;
    }
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType && !contentType.startsWith("video/")) {
      return undefined;
    }
    const contentLength = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return undefined;
    }
    const buffer = Buffer.from(await readResponseArrayBufferWithLimit(response, maxBytes));
    return buffer.byteLength > 0 ? buffer : undefined;
  } finally {
    if (response) {
      await cancelBody(response);
    }
  }
}

export async function downloadYouTubeMediaAttachment(
  mediaUrl: string,
  options: YouTubeMediaAttachmentOptions = {},
): Promise<YouTubeMediaAttachment | undefined> {
  const url = safeYouTubeHttpsUrl(mediaUrl);
  if (!url) return undefined;

  const maxBytes = options.attachmentSizeLimitBytes ?? DEFAULT_YOUTUBE_MEDIA_ATTACHMENT_MAX_BYTES;
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  try {
    const buffer = options.fetcher
      ? await downloadWithFetcher(url, options.fetcher, maxBytes, timeoutMs)
      : await downloadYouTubeVideoViaWorker(url, { maxBytes, timeoutMs });
    if (!buffer) {
      return undefined;
    }
    return {
      mediaUrl: `attachment://${YOUTUBE_MEDIA_ATTACHMENT_FILENAME}`,
      files: [new AttachmentBuilder(buffer, { name: YOUTUBE_MEDIA_ATTACHMENT_FILENAME })],
    };
  } catch {
    return undefined;
  }
}

export function replaceYouTubePreviewMedia(
  components: readonly unknown[],
  mediaUrl?: string,
  options: { fallback?: boolean } = {},
): APIMessageTopLevelComponent[] {
  return replacePreviewMedia(components, mediaUrl, {
    ...options,
    description: "YouTube video",
  });
}
