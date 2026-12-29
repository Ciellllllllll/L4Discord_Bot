import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { cleanupYouTubeVideoCache, persistYouTubeVideo } from "./videoStore.js";
import { Limiter, LimiterAbortError, WorkerBusyError } from "./limiter.js";
import { isGoogleVideoMediaUrl, resolveYouTubeVideoMediaWithRetry } from "./youtubeMedia.js";
import { resolveYouTubeAdaptiveVideoMedia } from "./youtubeAdaptiveMedia.js";
import { fetchYouTubeChannelVideos, isYouTubeVideoPubliclyPlayable } from "./youtubeChannel.js";
import { downloadGoogleVideoToBuffer } from "./googleVideoBufferDownload.js";
import { muxVideoWithFfmpeg } from "./ffmpegMux.js";

const MAX_JSON_BODY_BYTES = 64 * 1024;
const MAX_TIMEOUT_MS = 600_000;
const MAX_DOWNLOAD_TIMEOUT_MS = 600_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
const MAX_YOUTUBE_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const MAX_MUX_OUTPUT_BYTES = 100 * 1024 * 1024;
const MAX_MUX_REQUEST_BYTES = 110 * 1024 * 1024;
const MUX_LENGTH_HEADER_BYTES = 4;
const MUX_REQUEST_SLACK_BYTES = 4 * 1024 * 1024;
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const videoIdSchema = z.string().regex(VIDEO_ID_PATTERN);
const timeoutSchema = z.number().int().positive().max(MAX_TIMEOUT_MS);

const resolveMediaSchema = z.object({
  url: z.string().min(1).max(4096),
  timeoutMs: timeoutSchema.optional(),
  maxBytes: z.number().int().positive().max(MAX_DOWNLOAD_BYTES).optional(),
  bypassCache: z.boolean().optional(),
});

const persistSchema = z.object({
  videoId: videoIdSchema,
  videoUrl: z.string().min(1).max(4096),
  publicBaseUrl: z.string().min(1).max(4096),
  timeoutMs: timeoutSchema,
  minFreeBytes: z.number().int().nonnegative(),
  cacheMaxBytes: z.number().int().positive().optional(),
  retentionDays: z.number().int().positive().optional(),
});

const cacheCleanupSchema = z.object({
  cacheMaxBytes: z.number().int().positive().optional(),
  retentionDays: z.number().int().positive().optional(),
});

const cacheExistsSchema = z.object({
  videoId: videoIdSchema,
});

const channelVideosSchema = z.object({
  channelId: z.string().min(1).max(200),
  timeoutMs: timeoutSchema.optional(),
});

const playabilitySchema = z.object({
  videoId: z.string().min(1).max(128),
  timeoutMs: timeoutSchema.optional(),
});

const downloadSchema = z.object({
  mediaUrl: z.string().min(1).max(4096),
  maxBytes: z.number().int().positive().max(MAX_YOUTUBE_DOWNLOAD_BYTES),
  timeoutMs: z.number().int().positive().max(MAX_DOWNLOAD_TIMEOUT_MS).optional(),
});

export type MediaServerOptions = {
  videoDir: string;
  limiter?: Limiter;
  persistVideo?: typeof persistYouTubeVideo;
  resolveMedia?: typeof resolveYouTubeVideoMediaWithRetry;
  fetchChannelVideos?: typeof fetchYouTubeChannelVideos;
  checkPlayability?: typeof isYouTubeVideoPubliclyPlayable;
  downloadVideo?: typeof downloadGoogleVideoToBuffer;
  allowedPublicOrigins?: ReadonlySet<string>;
};

class HttpError extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;

  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body.error === "string" ? body.error : "request failed");
    this.name = "HttpError";
    this.status = status;
    this.body = body;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) {
    return;
  }
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": payload.byteLength,
  });
  res.end(payload);
}

function sendBinary(res: ServerResponse, status: number, contentType: string, payload: Buffer): void {
  if (res.writableEnded) {
    return;
  }
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": payload.byteLength,
  });
  res.end(payload);
}

function readBodyWithLimit(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declaredLength = Number(req.headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    req.resume();
    return Promise.reject(new HttpError(413, { error: "payload_too_large" }));
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };
    const rejectOnce = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      // 残りの本文は読み捨てて、応答だけを返す。
      req.resume();
      reject(error);
    };
    const onData = (chunk: Buffer | string): void => {
      if (settled) {
        return;
      }
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      totalBytes += buffer.byteLength;
      if (totalBytes > maxBytes) {
        rejectOnce(new HttpError(413, { error: "payload_too_large" }));
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (): void => {
      rejectOnce(new Error("request stream failed"));
    };
    const onAborted = (): void => {
      rejectOnce(new Error("request aborted"));
    };

    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
    req.once("aborted", onAborted);
  });
}

async function readJsonBody<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const raw = await readBodyWithLimit(req, MAX_JSON_BODY_BYTES);
  let value: unknown;
  try {
    value = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new HttpError(400, { error: "invalid_json" });
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new HttpError(400, { error: "invalid_request" });
  }
  return parsed.data;
}

function requestAbortSignal(res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  res.once("close", () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  });
  return controller.signal;
}

function parseMaxOutputBytes(value: string | undefined): number | null {
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_MUX_OUTPUT_BYTES) {
    return null;
  }
  return parsed;
}

async function handleMux(
  req: IncomingMessage,
  res: ServerResponse,
  limiter: Limiter,
  signal: AbortSignal,
): Promise<void> {
  const rawContentType = req.headers["content-type"];
  const contentType = (Array.isArray(rawContentType) ? rawContentType[0] : rawContentType ?? "")
    .split(";", 1)[0]
    .trim()
    .toLowerCase();
  if (contentType !== "application/octet-stream") {
    throw new HttpError(400, { error: "invalid_content_type" });
  }

  const rawMaxOutputBytes = req.headers["x-max-output-bytes"];
  const maxOutputBytesText = Array.isArray(rawMaxOutputBytes) ? rawMaxOutputBytes[0] : rawMaxOutputBytes;
  const maxOutputBytes = parseMaxOutputBytes(maxOutputBytesText);
  if (maxOutputBytes === null) {
    throw new HttpError(400, { error: "invalid_max_output_bytes" });
  }

  const maxRequestBytes = Math.min(
    MAX_MUX_REQUEST_BYTES,
    maxOutputBytes + MUX_LENGTH_HEADER_BYTES + MUX_REQUEST_SLACK_BYTES,
  );
  // 実行枠を取る前に大きなリクエスト本体を読み込まない（同時受信でメモリを圧迫しないため）。
  const result = await limiter.run(async () => {
    const body = await readBodyWithLimit(req, maxRequestBytes);
    if (body.byteLength < MUX_LENGTH_HEADER_BYTES) {
      throw new HttpError(400, { error: "invalid_request" });
    }
    const videoLength = body.readUInt32BE(0);
    if (videoLength <= 0 || videoLength + MUX_LENGTH_HEADER_BYTES > body.byteLength) {
      throw new HttpError(400, { error: "invalid_request" });
    }
    const video = body.subarray(MUX_LENGTH_HEADER_BYTES, MUX_LENGTH_HEADER_BYTES + videoLength);
    const audioBytes = body.subarray(MUX_LENGTH_HEADER_BYTES + videoLength);
    const audio = audioBytes.byteLength > 0 ? audioBytes : undefined;
    return await muxVideoWithFfmpeg(video, audio, { maxOutputBytes, signal });
  }, signal);
  if (!result.ok) {
    sendJson(res, 422, { ok: false, reason: result.reason });
    return;
  }
  sendBinary(res, 200, "video/mp4", result.buffer);
}

async function handleDownload(
  options: MediaServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
  limiter: Limiter,
  signal: AbortSignal,
): Promise<void> {
  const body = await readJsonBody(req, downloadSchema);
  if (!isGoogleVideoMediaUrl(body.mediaUrl)) {
    throw new HttpError(400, { error: "invalid_media_url" });
  }

  const downloadVideo = options.downloadVideo ?? downloadGoogleVideoToBuffer;
  const result = await limiter.run(async () => {
    const timeoutSignal = AbortSignal.timeout(body.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS);
    const combinedSignal = AbortSignal.any([signal, timeoutSignal]);
    return await downloadVideo(body.mediaUrl, {
      maxBytes: body.maxBytes,
      signal: combinedSignal,
      headers: { Accept: "video/mp4,video/*;q=0.9,*/*;q=0.1" },
    });
  }, signal);

  if (result.status === "ok") {
    sendBinary(res, 200, "video/mp4", result.buffer);
    return;
  }
  const isClientFailure = result.reason === "video_too_large"
    || result.reason === "invalid_source_content_type";
  sendJson(res, isClientFailure ? 422 : 502, { ok: false, reason: result.reason });
}

// 同じ videoId の保存処理を直列に実行する。後続は前の完了を待ってから始まる。
async function runSerializedByKey<T>(
  queues: Map<string, Promise<void>>,
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  queues.set(key, tail);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (queues.get(key) === tail) {
      queues.delete(key);
    }
  }
}

async function routeRequest(
  options: MediaServerOptions,
  limiter: Limiter,
  persistQueue: Map<string, Promise<void>>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  if (req.method === "GET" && pathname === "/health") {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method !== "POST") {
    sendJson(res, 404, { error: "not_found" });
    return;
  }

  const signal = requestAbortSignal(res);
  switch (pathname) {
    case "/youtube/resolve-media": {
      const body = await readJsonBody(req, resolveMediaSchema);
      const resolveMedia = options.resolveMedia ?? resolveYouTubeVideoMediaWithRetry;
      const result = await limiter.run(() => resolveMedia(body.url, {
        timeoutMs: body.timeoutMs,
        maxBytes: body.maxBytes,
        bypassCache: body.bypassCache,
        signal,
      }), signal);
      sendJson(res, 200, result);
      return;
    }
    case "/youtube/persist": {
      const body = await readJsonBody(req, persistSchema);
      const persistVideo = options.persistVideo ?? persistYouTubeVideo;
      const result = await limiter.run(
        () => runSerializedByKey(persistQueue, body.videoId, () => persistVideo(
          { videoId: body.videoId, videoUrl: body.videoUrl },
          {
            directory: options.videoDir,
            publicBaseUrl: body.publicBaseUrl,
            timeoutMs: body.timeoutMs,
            minFreeBytes: body.minFreeBytes,
            cacheMaxBytes: body.cacheMaxBytes,
            retentionDays: body.retentionDays,
            adaptiveMediaResolver: resolveYouTubeAdaptiveVideoMedia,
            allowedPublicOrigins: options.allowedPublicOrigins,
            signal,
          },
        )),
        signal,
      );
      sendJson(res, 200, result);
      return;
    }
    case "/youtube/cache/cleanup": {
      const body = await readJsonBody(req, cacheCleanupSchema);
      const result = await cleanupYouTubeVideoCache({
        directory: options.videoDir,
        cacheMaxBytes: body.cacheMaxBytes,
        retentionDays: body.retentionDays,
      });
      sendJson(res, 200, { evictedVideoIds: result.evictedVideoIds });
      return;
    }
    case "/youtube/cache/exists": {
      const body = await readJsonBody(req, cacheExistsSchema);
      let exists = false;
      try {
        const metadata = await stat(join(options.videoDir, `${body.videoId}.mp4`));
        exists = metadata.isFile();
      } catch {
        exists = false;
      }
      sendJson(res, 200, { exists });
      return;
    }
    case "/youtube/channel-videos": {
      const body = await readJsonBody(req, channelVideosSchema);
      const fetchChannelVideos = options.fetchChannelVideos ?? fetchYouTubeChannelVideos;
      const result = await limiter.run(
        () => fetchChannelVideos(body.channelId, { timeoutMs: body.timeoutMs, signal }),
        signal,
      );
      sendJson(res, 200, result);
      return;
    }
    case "/youtube/playability": {
      const body = await readJsonBody(req, playabilitySchema);
      const checkPlayability = options.checkPlayability ?? isYouTubeVideoPubliclyPlayable;
      const outcome = await limiter.run(async () => {
        try {
          const playable = await checkPlayability(body.videoId, {
            timeoutMs: body.timeoutMs,
            signal,
          });
          return { ok: true as const, playable };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.warn(JSON.stringify({
            event: "youtube_playability_failed",
            videoId: body.videoId,
            error: message,
          }));
          return { ok: false as const, error: message };
        }
      }, signal);
      sendJson(res, 200, outcome);
      return;
    }
    case "/youtube/download":
      await handleDownload(options, req, res, limiter, signal);
      return;
    case "/media/mux":
      await handleMux(req, res, limiter, signal);
      return;
    default:
      sendJson(res, 404, { error: "not_found" });
  }
}

function handleRouteError(res: ServerResponse, error: unknown): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (error instanceof HttpError) {
    sendJson(res, error.status, error.body);
    return;
  }
  if (error instanceof WorkerBusyError) {
    sendJson(res, 503, { error: "worker_busy" });
    return;
  }
  if (error instanceof LimiterAbortError) {
    res.destroy();
    return;
  }
  console.error("media worker request failed:", error);
  sendJson(res, 500, { error: "internal_error" });
}

export function createMediaServer(options: MediaServerOptions): Server {
  const limiter = options.limiter ?? new Limiter();
  const persistQueue = new Map<string, Promise<void>>();
  return createServer((req, res) => {
    void routeRequest(options, limiter, persistQueue, req, res).catch((error: unknown) => {
      handleRouteError(res, error);
    });
  });
}
