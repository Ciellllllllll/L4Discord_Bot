import { readResponseArrayBufferWithLimit } from "./httpLimits.js";
import {
  createGoogleVideoFetcher,
  isVideoOrAudioContentType,
  makeGoogleVideoRequestInit,
  runParallelGoogleVideoDownload,
  type ChunkSink,
  type GoogleVideoFetchOptions,
  type GoogleVideoFileDownloadOptions,
  type ParallelCoreResult,
} from "./googleVideoDownload.js";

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
  const contentLength =
    parsedLength !== null && Number.isFinite(parsedLength) ? parsedLength : null;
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
