import type { Logger } from "pino";
import { ClientType, Innertube, Platform } from "youtubei.js";
import type { Types } from "youtubei.js";
import { setTimeout as delay } from "node:timers/promises";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const CACHE_TTL_MS = 5 * 60 * 1000;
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
let mediaLogger: Pick<Logger, "warn"> | undefined;

// 動画取得の失敗原因を残すログの出力先。呼び出し元が多いため、起動時に1回だけ受け取る。
export function setYouTubeMediaLogger(logger: Pick<Logger, "warn">): void {
  mediaLogger = logger;
}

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

  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (YOUTU_BE_HOSTS.has(host)) {
    const id = parsed.pathname.split("/").filter(Boolean)[0];
    return id || null;
  }
  if (!YOUTUBE_HOSTS.has(host)) return null;

  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts[0] === "watch") return parsed.searchParams.get("v") || null;
  if (["shorts", "live", "embed", "v"].includes(parts[0] ?? "")) return parts[1] || null;
  return null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function numberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function installJavaScriptEvaluator(): void {
  if (evaluatorInstalled) return;

  Platform.shim.eval = (data: Types.BuildScriptResult, env: Record<string, Types.VMPrimative>) => {
    const argumentNames = Object.keys(env);
    const evaluate = new Function(...argumentNames, data.output) as (...values: unknown[]) => unknown;
    return evaluate(...Object.values(env)) as Record<string, unknown> | undefined;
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
export function createReusableYouTubeClientFactory(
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

// Bot 起動時に接続を事前初期化しておき、最初の動画投稿での待ち時間を無くす。
export function warmUpYouTubeVideoMedia(): void {
  void getDefaultClient().catch(() => undefined);
}

function makeCacheKey(videoId: string, maxBytes: number): string {
  return `${videoId}:${maxBytes}`;
}

class TimeoutError extends Error {
  constructor() {
    super("YouTube InnerTube request timed out");
    this.name = "TimeoutError";
  }
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  // タイムアウト後に元の Promise が遅れて reject しても未処理拒否にならないよう吸収する
  promise.catch(() => undefined);
  return Promise.race([
    promise,
    delay(timeoutMs, undefined, { ref: false }).then(() => {
      throw new TimeoutError();
    }),
  ]);
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof TimeoutError
    || (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"));
}

function isSuitableFormat(format: YouTubeStreamingFormat, maxBytes: number): format is YouTubeStreamingFormat & { url: string } {
  const url = stringValue(format.url);
  if (!url || !url.startsWith("https:") || url.toLowerCase().includes(".m3u8")) return false;
  const mimeType = stringValue(format.mime_type)?.toLowerCase() ?? "";
  if (!mimeType.startsWith("video/mp4")) return false;
  if (format.has_video !== true || format.has_audio !== true) return false;
  const height = numberValue(format.height);
  if (height === null || height > 720) return false;
  const contentLength = numberValue(format.content_length);
  if (contentLength !== null && contentLength > maxBytes) return false;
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

// 取得エラーの文面には拒否の理由が入らないため、失敗時だけ再生可否を問い合わせてログに添える。
async function describePlayability(
  client: YouTubeStreamingClient,
  videoId: string,
  timeoutMs: number,
): Promise<string | undefined> {
  if (!client.getBasicInfo) {
    return undefined;
  }
  try {
    const info = await withTimeout(client.getBasicInfo(videoId), timeoutMs);
    const { status, reason } = info.playability_status ?? {};
    return [status, reason].filter(Boolean).join(": ") || undefined;
  } catch (error) {
    return `playability check failed: ${errorMessage(error)}`;
  }
}

export async function resolveYouTubeVideoMedia(
  url: string,
  options: ResolveYouTubeVideoMediaOptions = {},
): Promise<ResolveYouTubeVideoMediaResult> {
  const videoId = extractYouTubeVideoId(url);
  if (!videoId) return { status: "fallback", reason: "invalid_url" };

  const now = options.nowMs?.() ?? Date.now();
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const cacheKey = makeCacheKey(videoId, maxBytes);
  const cached = cache.get(cacheKey);
  if (!options.bypassCache && cached && cached.expiresAt > now) return cached.result;
  if (cached) cache.delete(cacheKey);

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  // 失敗理由をログに残してから、代替表示の結果を返す。
  const errors: string[] = [];
  const fail = (reason: string, playability?: string): ResolveYouTubeVideoMediaResult => {
    mediaLogger?.warn(
      { videoId, reason, errors, playability },
      "youtube video media resolution failed",
    );
    return makeCacheResult(cacheKey, now, { status: "fallback", reason });
  };

  const factory = options.clientFactory ?? getDefaultClient;
  let client: YouTubeStreamingClient;
  try {
    client = await withTimeout(factory(), Math.max(1, deadline - Date.now()));
  } catch (err) {
    errors.push(`client: ${errorMessage(err)}`);
    return fail(isTimeoutError(err) ? "timeout" : "inner_tube_error");
  }

  // まず「最良」を1回だけ問い合わせ、サイズや解像度が上限を超えたときだけ 360p へ落とす。
  for (const quality of ["best", "360p"] as const) {
    if (deadline - Date.now() <= 0) {
      return fail("timeout");
    }
    try {
      const format = await withTimeout(client.getStreamingData(videoId, {
        type: "video+audio",
        format: "mp4",
        quality,
      }), Math.max(1, deadline - Date.now()));
      if (isSuitableFormat(format, maxBytes)) {
        return makeCacheResult(cacheKey, now, { status: "ok", mediaUrl: format.url });
      }
      if (quality === "best") {
        continue;
      }
      return makeCacheResult(cacheKey, now, { status: "fallback", reason: "no_suitable_format" });
    } catch (err) {
      const message = errorMessage(err);
      errors.push(`${quality}: ${message}`);
      if (isTimeoutError(err)) {
        return fail("timeout");
      }
      if (/no matching formats/i.test(message)) {
        return makeCacheResult(cacheKey, now, { status: "fallback", reason: "no_suitable_format" });
      }
      break;
    }
  }

  // 取得がエラーのときは接続が拒否されている可能性があるため、捨てて次の試行で作り直す。
  factory.reset?.();
  const playability = await describePlayability(client, videoId, Math.max(1, deadline - Date.now()));
  return fail("inner_tube_error", playability);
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
      if (lastResult.status === "ok") return lastResult;
    } catch {
      lastResult = { status: "fallback", reason: "inner_tube_error" };
    }
    if (attempt === 0) await wait(500);
  }
  return lastResult;
}
