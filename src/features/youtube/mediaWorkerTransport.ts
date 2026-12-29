import type { Logger } from "pino";

// media-worker クライアントの通信・タイムアウト・接続先の共通処理。

export const DEFAULT_MEDIA_WORKER_BASE_URL = "http://127.0.0.1:8788";
export const DEFAULT_RESOLVE_TIMEOUT_MS = 15_000;
export const DEFAULT_PERSIST_TIMEOUT_MS = 30_000;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000;
export const DEFAULT_CHANNEL_TIMEOUT_MS = 10_000;
export const DEFAULT_PLAYABILITY_TIMEOUT_MS = 10_000;
export const DEFAULT_CACHE_REQUEST_TIMEOUT_MS = 5_000;
export const DEFAULT_CACHE_CLEANUP_TIMEOUT_MS = 30_000;
export const MUX_CLIENT_TIMEOUT_MS = 25_000;
export const REQUEST_TIMEOUT_SLACK_MS = 5_000;
export const MAX_WORKER_TIMEOUT_MS = 600_000;
export const MAX_RESOLVE_MAX_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_RESOLVE_MAX_BYTES = 10 * 1024 * 1024;
export const MAX_YOUTUBE_DOWNLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_MUX_OUTPUT_BYTES = 100 * 1024 * 1024;
export const MUX_LENGTH_HEADER_BYTES = 4;
export const MEDIA_WORKER_UNAVAILABLE_REASON = "media_worker_unavailable";
export const MEDIA_WORKER_UNAVAILABLE_ERROR = "メディアワーカーに接続できませんでした。";

export type MediaWorkerRequestOptions = {
  baseUrl?: string;
  fetcher?: typeof fetch;
};

let mediaWorkerBaseUrl = DEFAULT_MEDIA_WORKER_BASE_URL;
let mediaWorkerLogger: Pick<Logger, "warn"> | undefined;

export function setMediaWorkerBaseUrl(url: string): void {
  mediaWorkerBaseUrl = url.trim().replace(/\/+$/, "");
}

export function setMediaWorkerLogger(logger: Pick<Logger, "warn">): void {
  mediaWorkerLogger = logger;
}

export function resolveBaseUrl(override: string | undefined): string {
  return (override?.trim() || mediaWorkerBaseUrl).replace(/\/+$/, "");
}

export function warnMediaWorker(event: string, fields: Record<string, unknown>): void {
  if (mediaWorkerLogger) {
    mediaWorkerLogger.warn(fields, event);
    return;
  }
  console.warn(JSON.stringify({ event, ...fields }));
}

export function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  const raw = value === undefined || !Number.isFinite(value) ? fallback : Math.trunc(value);
  return Math.min(Math.max(raw, min), max);
}

export function clampTimeoutMs(value: number | undefined, fallback: number): number {
  return clampInteger(value, fallback, 1, MAX_WORKER_TIMEOUT_MS);
}

// media-worker は内部で再試行や待ち行列を行うため、Bot 側の期限はその最大処理時間より長くする。
export function resolveMediaClientTimeoutMs(operationTimeoutMs: number): number {
  // /youtube/resolve-media は内部で2回試行する。
  return operationTimeoutMs * 2 + 10_000;
}

export function persistClientTimeoutMs(operationTimeoutMs: number): number {
  // /youtube/persist の単発処理の目安は約 4.7 × timeoutMs + 1,000ms（360p 再試行待機 500ms +
  // ffmpeg 停止猶予 500ms）＋初回の ffmpeg 確認最大 5 秒。Bot 側はこれにワーカーの待ち行列待機と
  // 通信オーバーヘッドの余裕を見込む（同一 videoId の先行処理待ちは含めない）。
  return operationTimeoutMs * 5 + 30_000;
}

export function youtubeChannelClientTimeoutMs(operationTimeoutMs: number): number {
  // channel-videos はクライアント取得待ちも含めて 1 つの timeoutMs で打ち切られる。
  // Bot 側はワーカーの待ち行列待機と通信オーバーヘッドの余裕を載せる。
  return operationTimeoutMs * 4 + 15_000;
}

export function youtubePlayabilityClientTimeoutMs(operationTimeoutMs: number): number {
  // playability はクライアント取得待ちも含めて 1 つの timeoutMs で打ち切られる。
  // Bot 側はワーカーの待ち行列待機と通信オーバーヘッドの余裕を載せる。
  return operationTimeoutMs * 3 + 15_000;
}

export function youtubeDownloadClientTimeoutMs(operationTimeoutMs: number): number {
  // /youtube/download は内部で timeoutMs の AbortSignal を1回だけ使う。
  return operationTimeoutMs + 15_000;
}

export function positiveIntegerOrUndefined(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) {
    return undefined;
  }
  const integer = Math.trunc(value);
  return integer > 0 ? integer : undefined;
}

function abortError(signal: AbortSignal | undefined): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

// 外部からの中断とクライアント側の待ち時間上限をまとめて扱う。
// fetch が signal を無視する実装でも待ち続けないよう、期限切れの拒否を Promise.race に混ぜる。
export async function withDeadline<T>(
  timeoutMs: number,
  outerSignal: AbortSignal | undefined,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (outerSignal?.aborted) {
    throw abortError(outerSignal);
  }
  const controller = new AbortController();
  const signal = outerSignal ? AbortSignal.any([outerSignal, controller.signal]) : controller.signal;
  let rejectDeadline!: (error: Error) => void;
  const deadline = new Promise<never>((_, reject) => {
    rejectDeadline = reject;
  });
  const timer = setTimeout(() => {
    controller.abort();
    rejectDeadline(new Error("media worker request timed out"));
  }, timeoutMs);
  const onAbort = (): void => {
    controller.abort();
    rejectDeadline(abortError(outerSignal));
  };
  outerSignal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([task(signal), deadline]);
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onAbort);
  }
}

export async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // 本文の破棄に失敗しても、応答は使わないので無視する。
  }
}

export type JsonResponse = {
  status: number;
  body: unknown;
};

export async function postJson(
  path: string,
  payload: unknown,
  options: MediaWorkerRequestOptions & { timeoutMs: number },
): Promise<JsonResponse | undefined> {
  const fetcher = options.fetcher ?? fetch;
  const url = `${resolveBaseUrl(options.baseUrl)}${path}`;
  try {
    return await withDeadline(options.timeoutMs, undefined, async (signal) => {
      const response = await fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(payload),
        signal,
      });
      let body: unknown;
      try {
        const text = await response.text();
        body = text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        body = undefined;
      }
      return { status: response.status, body };
    });
  } catch {
    return undefined;
  }
}
