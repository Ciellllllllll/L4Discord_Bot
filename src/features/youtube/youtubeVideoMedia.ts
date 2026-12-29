import type { Logger } from "pino";
import { setTimeout as delay } from "node:timers/promises";
import {
  resolveYouTubeVideoMediaViaWorker,
  setMediaWorkerLogger,
  type ResolveYouTubeVideoMediaResult as WorkerResolveResult,
} from "./mediaWorkerClient.js";

const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"]);
const YOUTU_BE_HOSTS = new Set(["youtu.be", "www.youtu.be"]);

export type ResolveYouTubeVideoMediaResult = WorkerResolveResult;

export type ResolveYouTubeVideoMediaOptions = {
  timeoutMs?: number;
  maxBytes?: number;
  bypassCache?: boolean;
  /** テスト用。省略時は起動時に設定した media-worker の接続先を使う */
  baseUrl?: string;
  /** テスト用。省略時はグローバルの fetch を使う */
  fetcher?: typeof fetch;
};

let mediaLogger: Pick<Logger, "warn"> | undefined;

// 動画取得の失敗原因を残すログの出力先。呼び出し元が多いため、起動時に1回だけ受け取る。
export function setYouTubeMediaLogger(logger: Pick<Logger, "warn">): void {
  mediaLogger = logger;
  setMediaWorkerLogger(logger);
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

export async function resolveYouTubeVideoMedia(
  url: string,
  options: ResolveYouTubeVideoMediaOptions = {},
): Promise<ResolveYouTubeVideoMediaResult> {
  const videoId = extractYouTubeVideoId(url);
  if (!videoId) {
    mediaLogger?.warn({ videoId: null, reason: "invalid_url" }, "youtube video media resolution failed");
    return { status: "fallback", reason: "invalid_url" };
  }
  const result = await resolveYouTubeVideoMediaViaWorker(url, {
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    ...(options.bypassCache !== undefined ? { bypassCache: options.bypassCache } : {}),
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetcher !== undefined ? { fetcher: options.fetcher } : {}),
  });
  if (result.status === "fallback") {
    mediaLogger?.warn({ videoId, reason: result.reason }, "youtube video media resolution failed");
  }
  return result;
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
  // 既定の media-worker 呼び出しはワーカー内部で既に2回試行するため、Bot 側では繰り返さない。
  // 明示的に既定の関数を渡された場合も同じ扱いにする。
  if (!deps.resolver || deps.resolver === resolveYouTubeVideoMedia) {
    const result = await resolveYouTubeVideoMedia(url, options);
    return result.status === "ok" && !isGoogleVideoMediaUrl(result.mediaUrl)
      ? { status: "fallback", reason: "invalid_google_url" }
      : result;
  }
  const resolver = deps.resolver;
  const wait = deps.wait ?? ((delayMs) => delay(delayMs));
  let lastResult: ResolveYouTubeVideoMediaResult = { status: "fallback", reason: "media_worker_unavailable" };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await resolver(url, attempt === 0 ? options : { ...options, bypassCache: true });
      lastResult = result.status === "ok" && !isGoogleVideoMediaUrl(result.mediaUrl)
        ? { status: "fallback", reason: "invalid_google_url" }
        : result;
      if (lastResult.status === "ok") return lastResult;
    } catch (error) {
      lastResult = { status: "fallback", reason: "media_worker_unavailable" };
      mediaLogger?.warn({ err: error, url }, "youtube video media resolution failed");
    }
    if (attempt === 0) await wait(500);
  }
  return lastResult;
}
