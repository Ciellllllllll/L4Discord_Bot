import { setTimeout as delay } from "node:timers/promises";
import { ClientType, Innertube, Platform } from "youtubei.js";
import type { Types } from "youtubei.js";
import { evaluateJavaScript } from "./jsEvaluator.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const CACHE_TTL_MS = 5 * 60 * 1000;
const RETRY_DELAY_MS = 500;
const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"]);
const YOUTU_BE_HOSTS = new Set(["youtu.be", "www.youtu.be"]);

export type YouTubeStreamingRequest = {
  type: "video+audio";
  format: "mp4";
  quality: string;
};

export type YouTubeStreamingFormat = {
  url?: string;
  mime_type?: string;
  height?: number;
  has_audio?: boolean;
  has_video?: boolean;
  content_length?: number;
};

export type YouTubeStreamingClient = {
  getStreamingData: (
    videoId: string,
    options: YouTubeStreamingRequest,
  ) => Promise<YouTubeStreamingFormat>;
  getBasicInfo?: (videoId: string) => Promise<{
    playability_status?: { status?: string; reason?: string };
  }>;
};

// reset() は、使い回している接続を捨てて、次の呼び出しで作り直させる。
export type YouTubeClientFactory = (() => Promise<YouTubeStreamingClient>) & {
  reset?: () => void;
};

export type ResolveYouTubeVideoMediaOptions = {
  timeoutMs?: number;
  maxBytes?: number;
  nowMs?: () => number;
  clientFactory?: YouTubeClientFactory;
  bypassCache?: boolean;
  signal?: AbortSignal;
};

export type ResolveYouTubeVideoMediaResult =
  | { status: "ok"; mediaUrl: string }
  | { status: "fallback"; reason: string };

type CacheEntry = {
  expiresAt: number;
  result: ResolveYouTubeVideoMediaResult;
};

const cache = new Map<string, CacheEntry>();
let evaluatorInstalled = false;

function stripTrailingUrlPunctuation(urlText: string): string {
  let out = urlText.trim();
  while (/[).,!?;:\]}>'"、。・]$/.test(out)) {
    out = out.slice(0, -1);
  }
  return out;
}

export function extractYouTubeVideoId(urlText: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(stripTrailingUrlPunctuation(urlText));
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (YOUTU_BE_HOSTS.has(host)) {
    const id = parsed.pathname.split("/").filter(Boolean)[0];
    return id || null;
  }
  if (!YOUTUBE_HOSTS.has(host)) {
    return null;
  }

  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts[0] === "watch") {
    return parsed.searchParams.get("v") || null;
  }
  if (["shorts", "live", "embed", "v"].includes(parts[0] ?? "")) {
    return parts[1] || null;
  }
  return null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function numberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

// youtubei.js がプレイヤー JS を評価するとき、必ず使い捨ての子プロセスへ処理を渡す。
export function installJavaScriptEvaluator(): void {
  if (evaluatorInstalled) {
    return;
  }
  Platform.shim.eval = async (
    data: Types.BuildScriptResult,
    env: Record<string, Types.VMPrimative>,
  ): Promise<Types.EvalResult> => {
    const value = await evaluateJavaScript(data.output, env);
    return value as Types.EvalResult;
  };
  evaluatorInstalled = true;
}

// 動画の取得には、スマートフォン向けWeb（MWEB）の接続を使う。
// ANDROID・IOS・WEB の接続では、映像と音声が一体の mp4 を YouTube が返さなくなったため。
async function createDefaultClient(): Promise<YouTubeStreamingClient> {
  installJavaScriptEvaluator();
  return await Innertube.create({
    lang: "ja",
    location: "JP",
    client_type: ClientType.MWEB,
  });
}

// YouTube への接続を1つ作って使い回す。作成に失敗したときと reset() の後は、作り直す。
function createReusableYouTubeClientFactory(
  createClient: () => Promise<YouTubeStreamingClient>,
): YouTubeClientFactory {
  let clientPromise: Promise<YouTubeStreamingClient> | undefined;

  const factory = async (): Promise<YouTubeStreamingClient> => {
    clientPromise ??= createClient();
    try {
      return await clientPromise;
    } catch (err) {
      clientPromise = undefined;
      throw err;
    }
  };
  return Object.assign(factory, {
    reset: () => {
      clientPromise = undefined;
    },
  });
}

const getDefaultClient = createReusableYouTubeClientFactory(createDefaultClient);

function makeCacheKey(videoId: string, maxBytes: number): string {
  return `${videoId}:${maxBytes}`;
}

class TimeoutError extends Error {
  constructor() {
    super("YouTube InnerTube request timed out");
    this.name = "TimeoutError";
  }
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  // タイムアウト後に元の Promise が遅れて reject しても未処理拒否にならないよう吸収する
  promise.catch(() => undefined);
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const abortReason = (): Error => {
      if (signal?.reason instanceof Error) {
        return signal.reason;
      }
      const error = new Error("aborted");
      error.name = "AbortError";
      return error;
    };
    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(abortReason());
    };
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      reject(new TimeoutError());
    }, timeoutMs);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then((value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    }, (error: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
  });
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof TimeoutError
    || (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"));
}

function isSuitableFormat(
  format: YouTubeStreamingFormat,
  maxBytes: number,
): format is YouTubeStreamingFormat & { url: string } {
  const url = stringValue(format.url);
  if (!url || !url.startsWith("https:") || url.toLowerCase().includes(".m3u8")) {
    return false;
  }
  const mimeType = stringValue(format.mime_type)?.toLowerCase() ?? "";
  if (!mimeType.startsWith("video/mp4")) {
    return false;
  }
  if (format.has_video !== true || format.has_audio !== true) {
    return false;
  }
  const height = numberValue(format.height);
  if (height === null || height > 720) {
    return false;
  }
  const contentLength = numberValue(format.content_length);
  if (contentLength !== null && contentLength > maxBytes) {
    return false;
  }
  return true;
}

// 期限切れのキーは同じ動画を呼ぶまで残るため、新しい結果を書くときにまとめて消す。
function pruneExpiredCache(now: number): void {
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) {
      cache.delete(key);
    }
  }
}

function makeCacheResult(
  cacheKey: string,
  now: number,
  result: ResolveYouTubeVideoMediaResult,
): ResolveYouTubeVideoMediaResult {
  pruneExpiredCache(now);
  cache.set(cacheKey, { expiresAt: now + CACHE_TTL_MS, result });
  return result;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logMediaResolveFailure(fields: {
  videoId: string | null;
  reason: string;
  detail?: string;
  attempt?: number;
}): void {
  console.warn(JSON.stringify({
    event: "youtube_media_resolve_failed",
    ...fields,
  }));
}

export async function resolveYouTubeVideoMedia(
  url: string,
  options: ResolveYouTubeVideoMediaOptions = {},
): Promise<ResolveYouTubeVideoMediaResult> {
  const videoId = extractYouTubeVideoId(url);
  if (!videoId) {
    logMediaResolveFailure({ videoId: null, reason: "invalid_url" });
    return { status: "fallback", reason: "invalid_url" };
  }

  const now = options.nowMs?.() ?? Date.now();
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const cacheKey = makeCacheKey(videoId, maxBytes);
  const cached = cache.get(cacheKey);
  if (!options.bypassCache && cached && cached.expiresAt > now) {
    return cached.result;
  }
  if (cached) {
    cache.delete(cacheKey);
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  const fail = (reason: string, detail?: string): ResolveYouTubeVideoMediaResult => {
    logMediaResolveFailure({ videoId, reason, ...(detail ? { detail } : {}) });
    if (reason === "aborted") {
      return { status: "fallback", reason };
    }
    return makeCacheResult(cacheKey, now, { status: "fallback", reason });
  };
  const fallbackResult = (reason: string, detail?: string): ResolveYouTubeVideoMediaResult => {
    logMediaResolveFailure({ videoId, reason, ...(detail ? { detail } : {}) });
    return makeCacheResult(cacheKey, now, { status: "fallback", reason });
  };

  const factory = options.clientFactory ?? getDefaultClient;
  let client: YouTubeStreamingClient;
  try {
    client = await withTimeout(factory(), Math.max(1, deadline - Date.now()), options.signal);
  } catch (err) {
    if (options.signal?.aborted) {
      return fail("aborted", errorMessage(err));
    }
    return fail(isTimeoutError(err) ? "timeout" : "inner_tube_error", errorMessage(err));
  }

  // まず「最良」を1回だけ問い合わせ、サイズや解像度が上限を超えたときだけ 360p へ落とす。
  let lastError: string | undefined;
  for (const quality of ["best", "360p"] as const) {
    if (options.signal?.aborted) {
      return fail("aborted");
    }
    if (deadline - Date.now() <= 0) {
      return fail("timeout");
    }
    try {
      const format = await withTimeout(client.getStreamingData(videoId, {
        type: "video+audio",
        format: "mp4",
        quality,
      }), Math.max(1, deadline - Date.now()), options.signal);
      if (isSuitableFormat(format, maxBytes)) {
        return makeCacheResult(cacheKey, now, { status: "ok", mediaUrl: format.url });
      }
      if (quality === "best") {
        continue;
      }
      return fallbackResult("no_suitable_format");
    } catch (err) {
      const message = errorMessage(err);
      lastError = message;
      if (options.signal?.aborted) {
        return fail("aborted", message);
      }
      if (isTimeoutError(err)) {
        return fail("timeout", message);
      }
      if (/no matching formats/i.test(message)) {
        return fallbackResult("no_suitable_format", message);
      }
      break;
    }
  }

  // 取得がエラーのときは接続が拒否されている可能性があるため、捨てて次の試行で作り直す。
  factory.reset?.();
  return fail("inner_tube_error", lastError);
}

export function isGoogleVideoMediaUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    return parsed.protocol === "https:"
      && (host === "googlevideo.com" || host.endsWith(".googlevideo.com"));
  } catch {
    return false;
  }
}

export async function resolveYouTubeVideoMediaWithRetry(
  url: string,
  options: ResolveYouTubeVideoMediaOptions = {},
  deps: {
    resolver?: typeof resolveYouTubeVideoMedia;
    wait?: (delayMs: number) => Promise<void>;
  } = {},
): Promise<ResolveYouTubeVideoMediaResult> {
  const resolver = deps.resolver ?? resolveYouTubeVideoMedia;
  const wait = deps.wait ?? ((delayMs) => delay(delayMs));
  let lastResult: ResolveYouTubeVideoMediaResult = { status: "fallback", reason: "inner_tube_error" };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await resolver(url, attempt === 0 ? options : { ...options, bypassCache: true });
      lastResult = result.status === "ok" && !isGoogleVideoMediaUrl(result.mediaUrl)
        ? { status: "fallback", reason: "invalid_google_url" }
        : result;
      if (lastResult.status === "ok") {
        return lastResult;
      }
    } catch (error) {
      lastResult = { status: "fallback", reason: "inner_tube_error" };
      logMediaResolveFailure({
        videoId: extractYouTubeVideoId(url),
        reason: lastResult.reason,
        detail: errorMessage(error),
        attempt: attempt + 1,
      });
    }
    if (attempt === 0) {
      await wait(RETRY_DELAY_MS);
    }
  }
  if (lastResult.status === "fallback") {
    logMediaResolveFailure({
      videoId: extractYouTubeVideoId(url),
      reason: lastResult.reason,
      attempt: 2,
    });
  }
  return lastResult;
}
