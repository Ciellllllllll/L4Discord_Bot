import { createWriteStream } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  createGoogleVideoFetcher,
  isVideoOrAudioContentType,
  makeGoogleVideoRequestInit,
  runParallelGoogleVideoDownload,
  type ChunkSink,
  type GoogleVideoFileDownloadOptions,
  type ParallelCoreResult,
} from "./googleVideoDownload.js";

export type GoogleVideoFileDownloadResult =
  | { status: "ok"; contentLength: number; contentType: string | null }
  | { status: "error"; reason: string };

// Linux の pwrite(2) 等での短書き込み（partial write）を防ぎ、全バイトを確実に書き込む。
async function writeAllAtOffset(handle: FileHandle, chunk: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(
      chunk,
      offset,
      chunk.byteLength - offset,
      position + offset,
    );
    if (bytesWritten <= 0) {
      throw new Error("short write returned 0 bytes");
    }
    offset += bytesWritten;
  }
}

function makeFileSink(filePath: string): ChunkSink {
  let handle: FileHandle | undefined;
  return {
    prepare: async () => {
      handle = await open(filePath, "w");
    },
    write: async (chunk, offset) => {
      await writeAllAtOffset(handle!, chunk, offset);
    },
    close: async () => {
      await handle?.close().catch(() => undefined);
      handle = undefined;
    },
  };
}

async function writeSingleResponseToFile(
  response: Response,
  filePath: string,
  options: Pick<GoogleVideoFileDownloadOptions, "maxBytes" | "signal" | "beforeWrite">,
): Promise<GoogleVideoFileDownloadResult> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "error", reason: `source_http_${response.status}` };
  }
  const contentType = response.headers.get("content-type");
  if (!isVideoOrAudioContentType(contentType)) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "error", reason: "invalid_source_content_type" };
  }
  const contentLength = Number(response.headers.get("content-length"));
  if (!Number.isSafeInteger(contentLength) || contentLength <= 0) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "error", reason: "missing_source_content_length" };
  }
  if (contentLength > options.maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "error", reason: "video_too_large" };
  }
  const rejection = options.beforeWrite?.({ totalBytes: contentLength, contentType });
  if (rejection) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "error", reason: rejection };
  }
  if (!response.body) {
    return { status: "error", reason: "missing_source_body" };
  }

  let receivedBytes = 0;
  const enforceLimit = new Transform({
    transform(chunk, _encoding, callback) {
      receivedBytes += Buffer.byteLength(chunk);
      callback(receivedBytes > contentLength ? new Error("source exceeds content-length") : null, chunk);
    },
  });
  await pipeline(
    Readable.fromWeb(response.body as never),
    enforceLimit,
    createWriteStream(filePath, { flags: "w" }),
    ...(options.signal ? [{ signal: options.signal }] : []),
  );
  if (receivedBytes !== contentLength) {
    return { status: "error", reason: "incomplete_download" };
  }
  return { status: "ok", contentLength, contentType };
}

/**
 * 並列に受け取ったチャンクをメモリへまとめず、直接ファイルの各オフセットへ書き込む。
 */
export async function downloadGoogleVideoToFile(
  url: string,
  filePath: string,
  options: GoogleVideoFileDownloadOptions,
): Promise<GoogleVideoFileDownloadResult> {
  const fetcher = createGoogleVideoFetcher(options.fetcher);
  const allowSingleFallback = options.allowSingleFallback ?? true;
  const baseInit = makeGoogleVideoRequestInit(options);

  let result: ParallelCoreResult;
  try {
    result = await runParallelGoogleVideoDownload(url, makeFileSink(filePath), options);
  } catch {
    return { status: "error", reason: "download_error" };
  }

  if (result.status === "ok") {
    return { status: "ok", contentLength: result.totalBytes, contentType: result.contentType };
  }
  if (result.status === "rejected") {
    return { status: "error", reason: result.reason };
  }
  if (result.status === "single_response") {
    try {
      return await writeSingleResponseToFile(result.response, filePath, options);
    } catch {
      return { status: "error", reason: "download_error" };
    }
  }
  if (result.status === "fallback" && !allowSingleFallback) {
    return { status: "error", reason: "download_error" };
  }
  try {
    const response = await fetcher(url, baseInit);
    return await writeSingleResponseToFile(response, filePath, options);
  } catch {
    return { status: "error", reason: "download_error" };
  }
}
