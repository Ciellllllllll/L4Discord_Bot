import { z } from "zod";
import { readResponseArrayBufferWithLimit } from "../../core/http/fetchWithLimits.js";
import {
  cancelResponseBody,
  clampInteger,
  clampTimeoutMs,
  DEFAULT_CACHE_CLEANUP_TIMEOUT_MS,
  DEFAULT_CACHE_REQUEST_TIMEOUT_MS,
  DEFAULT_CHANNEL_TIMEOUT_MS,
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_PERSIST_TIMEOUT_MS,
  DEFAULT_PLAYABILITY_TIMEOUT_MS,
  DEFAULT_RESOLVE_MAX_BYTES,
  DEFAULT_RESOLVE_TIMEOUT_MS,
  MAX_MUX_OUTPUT_BYTES,
  MAX_RESOLVE_MAX_BYTES,
  MAX_YOUTUBE_DOWNLOAD_BYTES,
  MEDIA_WORKER_UNAVAILABLE_ERROR,
  MEDIA_WORKER_UNAVAILABLE_REASON,
  MUX_CLIENT_TIMEOUT_MS,
  MUX_LENGTH_HEADER_BYTES,
  persistClientTimeoutMs,
  positiveIntegerOrUndefined,
  postJson,
  REQUEST_TIMEOUT_SLACK_MS,
  resolveBaseUrl,
  resolveMediaClientTimeoutMs,
  warnMediaWorker,
  withDeadline,
  youtubeChannelClientTimeoutMs,
  youtubeDownloadClientTimeoutMs,
  youtubePlayabilityClientTimeoutMs,
  type MediaWorkerRequestOptions,
} from "./mediaWorkerTransport.js";

// media-worker の HTTP API を呼ぶクライアント。
// 応答はすべて zod で検証し、ワーカーの停止・タイムアウト・不正な応答では Bot を止めずに安全な代替結果を返す。

export type { MediaWorkerRequestOptions };
export { setMediaWorkerBaseUrl, setMediaWorkerLogger } from "./mediaWorkerTransport.js";

const nonEmptyStringSchema = z.string().min(1);
const evictedVideoIdsSchema = z.array(z.string());

const resolveMediaSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), mediaUrl: nonEmptyStringSchema }),
  z.object({ status: z.literal("fallback"), reason: nonEmptyStringSchema }),
]);

const persistedVideoSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("cached"),
    mediaUrl: nonEmptyStringSchema,
    evictedVideoIds: evictedVideoIdsSchema,
  }),
  z.object({
    status: z.literal("fallback"),
    reason: nonEmptyStringSchema,
    googleVideoUrl: nonEmptyStringSchema.optional(),
    evictedVideoIds: evictedVideoIdsSchema,
  }),
]);

const cacheCleanupSchema = z.object({ evictedVideoIds: evictedVideoIdsSchema });
const cacheExistsSchema = z.object({ exists: z.boolean() });

const channelVideoSchema = z.object({
  videoId: nonEmptyStringSchema,
  title: z.string(),
  publishedText: z.string().optional(),
  thumbnailUrl: z.string().optional(),
});

const channelVideosSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    channelTitle: nonEmptyStringSchema,
    videos: z.array(channelVideoSchema),
  }),
  z.object({ ok: z.literal(false), error: nonEmptyStringSchema }),
]);

const playabilitySchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), playable: z.boolean() }),
  z.object({ ok: z.literal(false), error: nonEmptyStringSchema }),
]);

const muxFailureSchema = z.object({
  ok: z.literal(false),
  reason: z.enum(["ffmpeg_unavailable", "ffmpeg_failed", "too_large", "aborted"]),
});

export type ResolveYouTubeVideoMediaResult =
  | { status: "ok"; mediaUrl: string }
  | { status: "fallback"; reason: string };

export type YouTubeVideoExistsResult =
  | { status: "ok"; exists: boolean }
  | { status: "unavailable" };

export type YouTubeVideoCacheCleanupResult =
  | { status: "ok"; evictedVideoIds: string[] }
  | { status: "unavailable" };

export type PersistedYouTubeVideo =
  | { status: "cached"; mediaUrl: string; evictedVideoIds: string[] }
  | { status: "fallback"; reason: string; googleVideoUrl?: string; evictedVideoIds: string[] };

export type YouTubeChannelVideo = {
  videoId: string;
  title: string;
  publishedText?: string;
  thumbnailUrl?: string;
};

export type YouTubeChannelVideosResult =
  | { ok: true; channelTitle: string; videos: YouTubeChannelVideo[] }
  | { ok: false; error: string };

export type ResolveYouTubeVideoMediaViaWorkerOptions = MediaWorkerRequestOptions & {
  timeoutMs?: number;
  maxBytes?: number;
  bypassCache?: boolean;
};

export type PersistYouTubeVideoViaWorkerOptions = MediaWorkerRequestOptions & {
  publicBaseUrl: string;
  timeoutMs: number;
  minFreeBytes: number;
  cacheMaxBytes?: number;
  retentionDays?: number;
};

export type CleanupYouTubeVideoCacheViaWorkerOptions = MediaWorkerRequestOptions & {
  cacheMaxBytes?: number;
  retentionDays?: number;
};

export type CheckYouTubeVideoExistsViaWorkerOptions = MediaWorkerRequestOptions & {
  timeoutMs?: number;
};

export type FetchYouTubeChannelVideosViaWorkerOptions = MediaWorkerRequestOptions & {
  timeoutMs?: number;
};

export type CheckYouTubeVideoPlayabilityViaWorkerOptions = MediaWorkerRequestOptions & {
  timeoutMs?: number;
};

export type DownloadYouTubeVideoViaWorkerOptions = MediaWorkerRequestOptions & {
  maxBytes: number;
  timeoutMs?: number;
};

export type MediaWorkerMuxFailureReason = "ffmpeg_unavailable" | "ffmpeg_failed" | "too_large" | "aborted";

export type MediaWorkerMuxResult =
  | { ok: true; buffer: Buffer }
  | { ok: false; reason: MediaWorkerMuxFailureReason };

export type MuxVideoViaWorkerOptions = MediaWorkerRequestOptions & {
  maxOutputBytes: number;
  signal?: AbortSignal;
};

export async function resolveYouTubeVideoMediaViaWorker(
  url: string,
  options: ResolveYouTubeVideoMediaViaWorkerOptions = {},
): Promise<ResolveYouTubeVideoMediaResult> {
  const operationTimeoutMs = clampTimeoutMs(options.timeoutMs, DEFAULT_RESOLVE_TIMEOUT_MS);
  const maxBytes = clampInteger(options.maxBytes, DEFAULT_RESOLVE_MAX_BYTES, 1, MAX_RESOLVE_MAX_BYTES);
  const payload = {
    url,
    timeoutMs: operationTimeoutMs,
    maxBytes,
    ...(options.bypassCache !== undefined ? { bypassCache: options.bypassCache } : {}),
  };
  const response = await postJson("/youtube/resolve-media", payload, {
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetcher !== undefined ? { fetcher: options.fetcher } : {}),
    timeoutMs: resolveMediaClientTimeoutMs(operationTimeoutMs),
  });
  if (!response || response.status !== 200) {
    return { status: "fallback", reason: MEDIA_WORKER_UNAVAILABLE_REASON };
  }
  const parsed = resolveMediaSchema.safeParse(response.body);
  if (!parsed.success) {
    return { status: "fallback", reason: MEDIA_WORKER_UNAVAILABLE_REASON };
  }
  return parsed.data;
}

export async function persistYouTubeVideoViaWorker(
  input: { videoId: string; videoUrl: string },
  options: PersistYouTubeVideoViaWorkerOptions,
): Promise<PersistedYouTubeVideo> {
  const timeoutMs = clampTimeoutMs(options.timeoutMs, DEFAULT_PERSIST_TIMEOUT_MS);
  const cacheMaxBytes = positiveIntegerOrUndefined(options.cacheMaxBytes);
  const retentionDays = positiveIntegerOrUndefined(options.retentionDays);
  const payload = {
    videoId: input.videoId,
    videoUrl: input.videoUrl,
    publicBaseUrl: options.publicBaseUrl,
    timeoutMs,
    minFreeBytes: Math.max(0, Math.trunc(Number.isFinite(options.minFreeBytes) ? options.minFreeBytes : 0)),
    ...(cacheMaxBytes !== undefined ? { cacheMaxBytes } : {}),
    ...(retentionDays !== undefined ? { retentionDays } : {}),
  };
  const response = await postJson("/youtube/persist", payload, {
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetcher !== undefined ? { fetcher: options.fetcher } : {}),
    timeoutMs: persistClientTimeoutMs(timeoutMs),
  });
  if (!response || response.status !== 200) {
    return { status: "fallback", reason: MEDIA_WORKER_UNAVAILABLE_REASON, evictedVideoIds: [] };
  }
  const parsed = persistedVideoSchema.safeParse(response.body);
  if (!parsed.success) {
    return { status: "fallback", reason: MEDIA_WORKER_UNAVAILABLE_REASON, evictedVideoIds: [] };
  }
  return parsed.data;
}

export async function cleanupYouTubeVideoCacheViaWorker(
  options: CleanupYouTubeVideoCacheViaWorkerOptions = {},
): Promise<YouTubeVideoCacheCleanupResult> {
  const cacheMaxBytes = positiveIntegerOrUndefined(options.cacheMaxBytes);
  const retentionDays = positiveIntegerOrUndefined(options.retentionDays);
  const payload = {
    ...(cacheMaxBytes !== undefined ? { cacheMaxBytes } : {}),
    ...(retentionDays !== undefined ? { retentionDays } : {}),
  };
  const response = await postJson("/youtube/cache/cleanup", payload, {
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetcher !== undefined ? { fetcher: options.fetcher } : {}),
    timeoutMs: DEFAULT_CACHE_CLEANUP_TIMEOUT_MS,
  });
  if (!response || response.status !== 200) {
    warnMediaWorker("youtube_video_cache_cleanup_failed", {
      reason: MEDIA_WORKER_UNAVAILABLE_REASON,
      status: response?.status,
    });
    return { status: "unavailable" };
  }
  const parsed = cacheCleanupSchema.safeParse(response.body);
  if (!parsed.success) {
    warnMediaWorker("youtube_video_cache_cleanup_failed", {
      reason: "invalid_response",
      status: response.status,
    });
    return { status: "unavailable" };
  }
  return { status: "ok", evictedVideoIds: parsed.data.evictedVideoIds };
}

export async function checkYouTubeVideoExistsViaWorker(
  videoId: string,
  options: CheckYouTubeVideoExistsViaWorkerOptions = {},
): Promise<YouTubeVideoExistsResult> {
  const operationTimeoutMs = clampTimeoutMs(options.timeoutMs, DEFAULT_CACHE_REQUEST_TIMEOUT_MS);
  const response = await postJson("/youtube/cache/exists", { videoId }, {
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetcher !== undefined ? { fetcher: options.fetcher } : {}),
    timeoutMs: operationTimeoutMs + REQUEST_TIMEOUT_SLACK_MS,
  });
  if (!response || response.status !== 200) {
    return { status: "unavailable" };
  }
  const parsed = cacheExistsSchema.safeParse(response.body);
  if (!parsed.success) {
    return { status: "unavailable" };
  }
  return { status: "ok", exists: parsed.data.exists };
}

export async function fetchYouTubeChannelVideosViaWorker(
  channelId: string,
  options: FetchYouTubeChannelVideosViaWorkerOptions = {},
): Promise<YouTubeChannelVideosResult> {
  const operationTimeoutMs = clampTimeoutMs(options.timeoutMs, DEFAULT_CHANNEL_TIMEOUT_MS);
  const response = await postJson("/youtube/channel-videos", {
    channelId,
    timeoutMs: operationTimeoutMs,
  }, {
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetcher !== undefined ? { fetcher: options.fetcher } : {}),
    timeoutMs: youtubeChannelClientTimeoutMs(operationTimeoutMs),
  });
  if (!response || response.status !== 200) {
    return { ok: false, error: MEDIA_WORKER_UNAVAILABLE_ERROR };
  }
  const parsed = channelVideosSchema.safeParse(response.body);
  if (!parsed.success) {
    return { ok: false, error: MEDIA_WORKER_UNAVAILABLE_ERROR };
  }
  return parsed.data;
}

export async function checkYouTubeVideoPlayabilityViaWorker(
  videoId: string,
  options: CheckYouTubeVideoPlayabilityViaWorkerOptions = {},
): Promise<boolean> {
  const operationTimeoutMs = clampTimeoutMs(options.timeoutMs, DEFAULT_PLAYABILITY_TIMEOUT_MS);
  const response = await postJson("/youtube/playability", {
    videoId,
    timeoutMs: operationTimeoutMs,
  }, {
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetcher !== undefined ? { fetcher: options.fetcher } : {}),
    timeoutMs: youtubePlayabilityClientTimeoutMs(operationTimeoutMs),
  });
  if (!response || response.status !== 200) {
    throw new Error(MEDIA_WORKER_UNAVAILABLE_ERROR);
  }
  const parsed = playabilitySchema.safeParse(response.body);
  if (!parsed.success) {
    throw new Error(MEDIA_WORKER_UNAVAILABLE_ERROR);
  }
  if (!parsed.data.ok) {
    throw new Error(parsed.data.error);
  }
  return parsed.data.playable;
}

export async function downloadYouTubeVideoViaWorker(
  mediaUrl: string,
  options: DownloadYouTubeVideoViaWorkerOptions,
): Promise<Buffer | undefined> {
  const maxBytes = clampInteger(options.maxBytes, MAX_YOUTUBE_DOWNLOAD_BYTES, 1, MAX_YOUTUBE_DOWNLOAD_BYTES);
  const operationTimeoutMs = clampTimeoutMs(options.timeoutMs, DEFAULT_DOWNLOAD_TIMEOUT_MS);
  const fetcher = options.fetcher ?? fetch;
  const url = `${resolveBaseUrl(options.baseUrl)}/youtube/download`;
  const payload = { mediaUrl, maxBytes, timeoutMs: operationTimeoutMs };
  try {
    return await withDeadline(youtubeDownloadClientTimeoutMs(operationTimeoutMs), undefined, async (signal) => {
      const response = await fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "video/mp4" },
        body: JSON.stringify(payload),
        signal,
      });
      if (response.status !== 200) {
        await cancelResponseBody(response);
        return undefined;
      }
      const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      if (contentType && !contentType.startsWith("video/")) {
        await cancelResponseBody(response);
        return undefined;
      }
      const contentLength = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await cancelResponseBody(response);
        return undefined;
      }
      try {
        const buffer = Buffer.from(await readResponseArrayBufferWithLimit(response, maxBytes));
        return buffer.byteLength > 0 ? buffer : undefined;
      } catch {
        return undefined;
      }
    });
  } catch {
    return undefined;
  }
}

export async function muxVideoViaWorker(
  video: Buffer,
  audio: Buffer | undefined,
  options: MuxVideoViaWorkerOptions,
): Promise<MediaWorkerMuxResult> {
  if (options.signal?.aborted) {
    return { ok: false, reason: "aborted" };
  }
  if (video.byteLength <= 0 || video.byteLength > 0xffffffff) {
    return { ok: false, reason: "ffmpeg_failed" };
  }
  const maxOutputBytes = clampInteger(options.maxOutputBytes, MAX_MUX_OUTPUT_BYTES, 1, MAX_MUX_OUTPUT_BYTES);
  const payload = Buffer.allocUnsafe(
    MUX_LENGTH_HEADER_BYTES + video.byteLength + (audio?.byteLength ?? 0),
  );
  payload.writeUInt32BE(video.byteLength, 0);
  video.copy(payload, MUX_LENGTH_HEADER_BYTES);
  if (audio) {
    audio.copy(payload, MUX_LENGTH_HEADER_BYTES + video.byteLength);
  }
  const fetcher = options.fetcher ?? fetch;
  const url = `${resolveBaseUrl(options.baseUrl)}/media/mux`;
  try {
    return await withDeadline(MUX_CLIENT_TIMEOUT_MS, options.signal, async (signal) => {
      const response = await fetcher(url, {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          "x-max-output-bytes": String(maxOutputBytes),
          accept: "video/mp4",
        },
        body: payload,
        signal,
      });
      if (response.status === 200) {
        const contentLength = Number(response.headers.get("content-length") ?? "");
        if (Number.isFinite(contentLength) && contentLength > maxOutputBytes) {
          await cancelResponseBody(response);
          return { ok: false, reason: "too_large" };
        }
        try {
          const buffer = Buffer.from(await readResponseArrayBufferWithLimit(response, maxOutputBytes));
          return buffer.byteLength > 0
            ? { ok: true, buffer }
            : { ok: false, reason: "ffmpeg_failed" };
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          return { ok: false, reason: message.includes("too large") ? "too_large" : "ffmpeg_failed" };
        }
      }
      if (response.status === 422) {
        let body: unknown;
        try {
          const text = await response.text();
          body = text.length > 0 ? JSON.parse(text) : undefined;
        } catch {
          body = undefined;
        }
        const parsed = muxFailureSchema.safeParse(body);
        return parsed.success
          ? { ok: false, reason: parsed.data.reason }
          : { ok: false, reason: "ffmpeg_unavailable" };
      }
      await cancelResponseBody(response);
      return { ok: false, reason: "ffmpeg_unavailable" };
    });
  } catch {
    if (options.signal?.aborted) {
      return { ok: false, reason: "aborted" };
    }
    return { ok: false, reason: "ffmpeg_unavailable" };
  }
}
