import { readResponseArrayBufferWithLimit } from "./httpLimits.js";
import { isGoogleVideoMediaUrl } from "./youtubeMedia.js";

// YouTube の動画ファイル（googlevideo.com）を、分割して並列にダウンロードする。
// clen が URL に無い動画でも、最初の1チャンクの Content-Range から全体サイズを読み取り、
// 追加の往復なしで残りの範囲を並列に取得する。

const MAX_PARALLEL_REQUESTS = 8;
const MIN_CHUNK_BYTES = 1024 * 1024;
const DEFAULT_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_SAFE_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type GoogleVideoFetcher = (url: string, init?: RequestInit) => Promise<Response>;

// リダイレクトを手動で追い、googlevideo.com の HTTPS へ向かうものだけを最大5回まで許可する。
// それ以外のホストや非 HTTPS へ飛ばすリダイレクトは、本文を破棄して即座に拒否する。
export function createGoogleVideoFetcher(baseFetcher?: GoogleVideoFetcher): GoogleVideoFetcher {
  const base = baseFetcher ?? fetch;
  return async (input: string, init?: RequestInit): Promise<Response> => {
    let currentUrl = input;
    for (let redirectCount = 0; ; redirectCount += 1) {
      const response = await base(currentUrl, { ...init, redirect: "manual" });
      if (!REDIRECT_STATUSES.has(response.status)) {
        return response;
      }
      const location = response.headers.get("location");
      if (!location) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error("redirect response is missing location");
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        await response.body?.cancel().catch(() => undefined);
        throw new Error("redirect location is invalid");
      }
      if (redirectCount >= MAX_SAFE_REDIRECTS || !isGoogleVideoMediaUrl(nextUrl)) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error("redirect target rejected");
      }
      await response.body?.cancel().catch(() => undefined);
      currentUrl = nextUrl;
    }
  };
}

export type GoogleVideoFetchOptions = {
  fetcher?: GoogleVideoFetcher;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  /** これより大きい動画は分割せず、呼び出し元がサイズ超過として扱う */
  maxBytes: number;
};

export type GoogleVideoFileDownloadOptions = GoogleVideoFetchOptions & {
  knownTotalBytes?: number;
  allowSingleFallback?: boolean;
  /** 書き込み前にサイズ・Content-Type を検証し、エラー理由文字列を返せば即座に中止する */
  beforeWrite?: (meta: { totalBytes: number | null; contentType: string | null }) => string | null;
};

export type ChunkSink = {
  prepare: (totalBytes: number, contentType: string | null) => Promise<void>;
  write: (chunk: Buffer, offset: number) => Promise<void>;
  close: () => Promise<void>;
};

export type ParallelCoreResult =
  | { status: "ok"; totalBytes: number; contentType: string | null }
  | { status: "single_response"; response: Response }
  | { status: "small_single" }
  | { status: "rejected"; reason: string }
  | { status: "fallback" };

type ByteRange = { start: number; end: number };

class DownloadRejectionError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "DownloadRejectionError";
  }
}

// googlevideo の URL の clen（動画のバイト数）を読む。無い・不正なら null。
export function googleVideoContentLength(url: string): number | null {
  try {
    const value = Number(new URL(url).searchParams.get("clen"));
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

// Content-Range ヘッダ（例: bytes 0-1048575/12345678）から全体サイズと範囲を取り出す。
export function parseContentRangeHeader(
  headerValue: string | null,
): { start: number; end: number; totalBytes: number } | null {
  if (!headerValue) {
    return null;
  }
  const match = /^bytes\s+(\d+)-(\d+)\/([1-9]\d*)$/i.exec(headerValue.trim());
  if (!match) {
    return null;
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  const totalBytes = Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(totalBytes)) {
    return null;
  }
  if (start < 0 || end < start || end >= totalBytes) {
    return null;
  }
  return { start, end, totalBytes };
}

function buildRanges(startOffset: number, totalBytes: number, chunkBytes: number): ByteRange[] {
  const ranges: ByteRange[] = [];
  for (let start = startOffset; start < totalBytes; start += chunkBytes) {
    ranges.push({ start, end: Math.min(start + chunkBytes, totalBytes) - 1 });
  }
  return ranges;
}

export function isVideoOrAudioContentType(contentType: string | null): boolean {
  if (!contentType) {
    return true;
  }
  const normalized = contentType.split(";", 1)[0].trim().toLowerCase();
  return normalized.startsWith("video/") || normalized.startsWith("audio/");
}

export function makeGoogleVideoRequestInit(
  options: Pick<GoogleVideoFetchOptions, "headers" | "signal">,
): RequestInit {
  return {
    ...(options.headers ? { headers: options.headers } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
}

function abortErrorFromSignal(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("download aborted");
}

// 全ワーカーが完全に終了するまで待機してから最初のエラーを投げる（ファイルハンドル競合を防ぐ）。
async function runRangePool(
  ranges: readonly ByteRange[],
  concurrency: number,
  abort: AbortController,
  signal: AbortSignal,
  worker: (range: ByteRange) => Promise<void>,
): Promise<void> {
  if (ranges.length === 0) {
    return;
  }
  let nextIndex = 0;
  let completedCount = 0;
  let firstError: unknown;
  let hasError = false;
  const workerCount = Math.min(concurrency, ranges.length);
  await Promise.allSettled(Array.from({ length: workerCount }, async () => {
    while (!signal.aborted) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= ranges.length) {
        return;
      }
      try {
        await worker(ranges[index]!);
        completedCount += 1;
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        abort.abort();
        return;
      }
    }
  }));
  if (hasError) {
    throw firstError;
  }
  if (signal.aborted || completedCount !== ranges.length) {
    throw abortErrorFromSignal(signal);
  }
}

async function fetchRangeChunk(
  fetcher: GoogleVideoFetcher,
  url: string,
  range: ByteRange,
  expectedTotalBytes: number | null,
  init: RequestInit,
): Promise<{ body: Buffer; contentType: string | null }> {
  const headers = {
    ...(init.headers as Record<string, string> | undefined),
    Range: `bytes=${range.start}-${range.end}`,
  };
  const response = await fetcher(url, { ...init, headers });
  if (response.status !== 206) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`range request returned HTTP ${response.status}`);
  }
  const parsed = parseContentRangeHeader(response.headers.get("content-range"));
  const isHeaderMismatch = !parsed
    || parsed.start !== range.start
    || parsed.end !== range.end
    || (expectedTotalBytes !== null && parsed.totalBytes !== expectedTotalBytes);
  if (isHeaderMismatch) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("range response header mismatch");
  }
  const contentType = response.headers.get("content-type");
  if (!isVideoOrAudioContentType(contentType)) {
    await response.body?.cancel().catch(() => undefined);
    throw new DownloadRejectionError("invalid_source_content_type");
  }
  const expectedLength = range.end - range.start + 1;
  const body = Buffer.from(await readResponseArrayBufferWithLimit(response, expectedLength));
  if (body.byteLength !== expectedLength) {
    throw new Error("range response length mismatch");
  }
  return { body, contentType };
}

type ParallelDownloadParams = {
  url: string;
  sink: ChunkSink;
  options: GoogleVideoFileDownloadOptions;
  fetcher: GoogleVideoFetcher;
  abort: AbortController;
  signal: AbortSignal;
  pooledInit: RequestInit;
};

// サイズが分かっている動画を全範囲並列に取得し、最初のチャンク検証通過後に sink を準備して書き込む。
async function downloadKnownSizeParallel(
  params: ParallelDownloadParams & { knownBytes: number },
): Promise<ParallelCoreResult> {
  const { url, sink, options, fetcher, abort, signal, pooledInit, knownBytes } = params;
  const ranges = buildRanges(0, knownBytes, DEFAULT_CHUNK_BYTES);
  let contentType: string | null = null;
  let preparePromise: Promise<void> | undefined;
  let rejectionReason: string | null = null;
  let writtenBytes = 0;

  try {
    await runRangePool(ranges, MAX_PARALLEL_REQUESTS, abort, signal, async (range) => {
      const chunk = await fetchRangeChunk(fetcher, url, range, knownBytes, pooledInit);
      if (rejectionReason) {
        throw new DownloadRejectionError(rejectionReason);
      }
      if (signal.aborted) {
        throw abortErrorFromSignal(signal);
      }
      if (!preparePromise) {
        contentType = chunk.contentType;
        const reason = options.beforeWrite?.({ totalBytes: knownBytes, contentType }) ?? null;
        if (reason) {
          rejectionReason = reason;
          throw new DownloadRejectionError(reason);
        }
        preparePromise = sink.prepare(knownBytes, contentType);
      }
      await preparePromise;
      if (rejectionReason) {
        throw new DownloadRejectionError(rejectionReason);
      }
      if (signal.aborted) {
        throw abortErrorFromSignal(signal);
      }
      await sink.write(chunk.body, range.start);
      writtenBytes += chunk.body.byteLength;
    });
    if (signal.aborted || writtenBytes !== knownBytes) {
      throw abortErrorFromSignal(signal);
    }
    return { status: "ok", totalBytes: knownBytes, contentType };
  } catch (error) {
    if (error instanceof DownloadRejectionError) {
      return { status: "rejected", reason: error.reason };
    }
    if (rejectionReason) {
      return { status: "rejected", reason: rejectionReason };
    }
    if (options.signal?.aborted) {
      throw error;
    }
    return { status: "fallback" };
  } finally {
    await sink.close().catch(() => undefined);
  }
}

// サイズ不明の動画は先頭チャンクを Range で取得し、Content-Range から全体サイズを得て残りを並列取得する。
async function downloadUnknownSizeParallel(params: ParallelDownloadParams): Promise<ParallelCoreResult> {
  const { url, sink, options, fetcher, abort, signal, pooledInit } = params;
  const firstEnd = Math.min(DEFAULT_CHUNK_BYTES, options.maxBytes) - 1;
  if (firstEnd < 0) {
    return { status: "rejected", reason: "video_too_large" };
  }

  let firstResponse: Response;
  try {
    firstResponse = await fetcher(url, {
      ...pooledInit,
      headers: { ...(options.headers ?? {}), Range: `bytes=0-${firstEnd}` },
    });
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }
    return { status: "fallback" };
  }

  if (firstResponse.status === 416) {
    await firstResponse.body?.cancel().catch(() => undefined);
    return { status: "fallback" };
  }
  if (firstResponse.status !== 206) {
    return { status: "single_response", response: firstResponse };
  }

  const contentType = firstResponse.headers.get("content-type");
  if (!isVideoOrAudioContentType(contentType)) {
    await firstResponse.body?.cancel().catch(() => undefined);
    return { status: "rejected", reason: "invalid_source_content_type" };
  }
  const parsedRange = parseContentRangeHeader(firstResponse.headers.get("content-range"));
  if (!parsedRange || parsedRange.start !== 0) {
    await firstResponse.body?.cancel().catch(() => undefined);
    return { status: "fallback" };
  }
  if (parsedRange.totalBytes > options.maxBytes) {
    await firstResponse.body?.cancel().catch(() => undefined);
    return { status: "rejected", reason: "video_too_large" };
  }
  const beforeReason = options.beforeWrite?.({ totalBytes: parsedRange.totalBytes, contentType });
  if (beforeReason) {
    await firstResponse.body?.cancel().catch(() => undefined);
    return { status: "rejected", reason: beforeReason };
  }

  const firstExpected = parsedRange.end - parsedRange.start + 1;
  const remainingRanges = buildRanges(parsedRange.end + 1, parsedRange.totalBytes, DEFAULT_CHUNK_BYTES);
  let rejectionReason: string | null = null;
  let writtenBytes = 0;
  let failed = false;

  try {
    await sink.prepare(parsedRange.totalBytes, contentType);
    const firstWritePromise = readResponseArrayBufferWithLimit(firstResponse, firstExpected)
      .then(async (buffer) => {
        const chunk = Buffer.from(buffer);
        if (chunk.byteLength !== firstExpected) {
          throw new Error("first range length mismatch");
        }
        if (signal.aborted) {
          throw abortErrorFromSignal(signal);
        }
        await sink.write(chunk, 0);
        writtenBytes += chunk.byteLength;
      })
      .catch((error: unknown) => {
        abort.abort();
        throw error;
      });
    const remainingPromise = runRangePool(remainingRanges, MAX_PARALLEL_REQUESTS, abort, signal, async (range) => {
      const chunk = await fetchRangeChunk(fetcher, url, range, parsedRange.totalBytes, pooledInit);
      if (signal.aborted) {
        throw abortErrorFromSignal(signal);
      }
      await sink.write(chunk.body, range.start);
      writtenBytes += chunk.body.byteLength;
    });
    const settled = await Promise.allSettled([firstWritePromise, remainingPromise]);
    for (const item of settled) {
      if (item.status === "rejected") {
        failed = true;
        if (item.reason instanceof DownloadRejectionError && !rejectionReason) {
          rejectionReason = item.reason.reason;
        }
      }
    }
  } catch (error) {
    failed = true;
    if (error instanceof DownloadRejectionError && !rejectionReason) {
      rejectionReason = error.reason;
    }
  } finally {
    abort.abort();
    await firstResponse.body?.cancel().catch(() => undefined);
    await sink.close().catch(() => undefined);
  }

  if (rejectionReason) {
    return { status: "rejected", reason: rejectionReason };
  }
  if (!failed && !options.signal?.aborted && writtenBytes === parsedRange.totalBytes) {
    return { status: "ok", totalBytes: parsedRange.totalBytes, contentType };
  }
  if (options.signal?.aborted) {
    throw abortErrorFromSignal(options.signal);
  }
  return { status: "fallback" };
}

// メモリ・ファイル共通のパイプライン並列ダウンロード核。
// 最初の1チャンクの検証が通るまで sink.prepare() を呼ばず、拒否時は書き込みを一切行わない。
export async function runParallelGoogleVideoDownload(
  url: string,
  sink: ChunkSink,
  options: GoogleVideoFileDownloadOptions,
): Promise<ParallelCoreResult> {
  if (options.signal?.aborted) {
    throw new Error("download aborted");
  }
  const fetcher = createGoogleVideoFetcher(options.fetcher);
  const baseInit = makeGoogleVideoRequestInit(options);
  const knownBytes = options.knownTotalBytes ?? googleVideoContentLength(url);

  if (knownBytes !== null && knownBytes > options.maxBytes) {
    return { status: "rejected", reason: "video_too_large" };
  }
  if (knownBytes !== null && knownBytes <= MIN_CHUNK_BYTES) {
    return { status: "small_single" };
  }

  const abort = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal;
  const pooledInit: RequestInit = { ...baseInit, signal };
  const params: ParallelDownloadParams = { url, sink, options, fetcher, abort, signal, pooledInit };

  if (knownBytes !== null) {
    return await downloadKnownSizeParallel({ ...params, knownBytes });
  }
  return await downloadUnknownSizeParallel(params);
}

export type GoogleVideoBufferResult =
  | { status: "ok"; buffer: Buffer; contentType: string | null }
  | { status: "error"; reason: string };

// メモリで受け取る呼び出し元向けに、失敗理由も返しながら Buffer をそのまま返す。
export async function downloadGoogleVideoToBuffer(
  url: string,
  options: GoogleVideoFetchOptions & Pick<GoogleVideoFileDownloadOptions, "beforeWrite">,
): Promise<GoogleVideoBufferResult> {
  const fetcher = createGoogleVideoFetcher(options.fetcher);
  const baseInit = makeGoogleVideoRequestInit(options);
  let output: Buffer | undefined;
  const sink: ChunkSink = {
    prepare: async (totalBytes) => {
      output = Buffer.alloc(totalBytes);
    },
    write: async (chunk, offset) => {
      chunk.copy(output!, offset);
    },
    close: async () => undefined,
  };
  let result: ParallelCoreResult;
  try {
    result = await runParallelGoogleVideoDownload(url, sink, options);
  } catch {
    return { status: "error", reason: options.signal?.aborted ? "aborted" : "download_error" };
  }
  if (result.status === "ok") {
    const buffer = output;
    output = undefined;
    if (!buffer || buffer.byteLength <= 0) {
      return { status: "error", reason: "missing_source_body" };
    }
    return { status: "ok", buffer, contentType: result.contentType };
  }
  // フォールバック時に不要な大容量バッファを即解放する
  output = undefined;
  if (result.status === "rejected") {
    return { status: "error", reason: result.reason };
  }
  let response: Response;
  if (result.status === "single_response") {
    response = result.response;
  } else {
    try {
      response = await fetcher(url, baseInit);
    } catch {
      return { status: "error", reason: options.signal?.aborted ? "aborted" : "download_error" };
    }
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "error", reason: `source_http_${response.status}` };
  }
  const contentType = response.headers.get("content-type");
  if (!isVideoOrAudioContentType(contentType)) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "error", reason: "invalid_source_content_type" };
  }
  const rawContentLength = response.headers.get("content-length");
  const parsedLength = rawContentLength !== null && rawContentLength.trim().length > 0
    ? Number(rawContentLength)
    : null;
  const contentLength = parsedLength !== null && Number.isFinite(parsedLength) ? parsedLength : null;
  if (contentLength !== null && contentLength > options.maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "error", reason: "video_too_large" };
  }
  const rejection = options.beforeWrite?.({ totalBytes: contentLength, contentType });
  if (rejection) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "error", reason: rejection };
  }
  try {
    const buffer = Buffer.from(await readResponseArrayBufferWithLimit(response, options.maxBytes));
    if (buffer.byteLength === 0) {
      return { status: "error", reason: "missing_source_body" };
    }
    return { status: "ok", buffer, contentType };
  } catch (error) {
    const reason = error instanceof Error && error.message.includes("too large")
      ? "video_too_large"
      : "download_error";
    return { status: "error", reason: options.signal?.aborted ? "aborted" : reason };
  }
}
