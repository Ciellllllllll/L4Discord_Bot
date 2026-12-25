import { fetchWithLimits } from "../../core/http/fetchWithLimits.js";

// 1回の通信を待つ上限。定期確認では、確認全体の上限（modelTrackerWatcher.ts の SOURCE_TIMEOUT_MS、20秒）が
// signal で渡され、先に働く。この値は、上限の無い signal で単体で使われたときに、待ち続けないための安全上限。
const REQUEST_TIMEOUT_MS = 30_000;

type FetchSourceOptions = {
  maxResponseBytes: number;
  headers?: Record<string, string>;
};

/** 情報源が失敗の応答を返したときのエラー。状態コードで、失敗の種類を見分けられるようにする。 */
export class SourceHttpError extends Error {
  constructor(readonly status: number, url: string) {
    super(`model tracker source responded with HTTP ${status}: ${url}`);
  }
}

type CachedSourceResult = {
  etag: string;
  parsed: unknown;
};

// 情報源の URL は決まった数しかないため、消したり期限切れにしたりしない
const parsedSourceResults = new Map<string, CachedSourceResult>();

/**
 * 情報源を取得する。応答の大きさに上限を設け、異常に大きい応答でメモリを使い切らないようにする。
 * API キーはヘッダーで渡す（URL に入れると、エラーのログにキーが残るため）。
 */
function requestSource(
  url: string,
  options: FetchSourceOptions,
  signal: AbortSignal,
): Promise<Response> {
  return fetchWithLimits(
    url,
    { headers: options.headers },
    {
      timeoutMs: REQUEST_TIMEOUT_MS,
      maxResponseBytes: options.maxResponseBytes,
      outerSignal: signal,
    },
  );
}

/** 情報源を取得し、失敗の応答（404 など）はエラーにする。 */
async function fetchSource(
  url: string,
  options: FetchSourceOptions,
  signal: AbortSignal,
): Promise<Response> {
  const response = await requestSource(url, options, signal);
  if (!response.ok) {
    throw new SourceHttpError(response.status, url);
  }
  return response;
}

export async function fetchSourceJson(
  url: string,
  options: FetchSourceOptions,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetchSource(url, options, signal);
  return response.json();
}

/**
 * 情報源を取得して解析する。前回の ETag があれば If-None-Match で問い合わせ、
 * 内容が変わっていない（304）ときは前回の解析結果を返す。
 * 覚えるのは解析後の結果だけで、応答の本文や JSON は残さない。
 * 解析に失敗した結果は覚えないので、次の確認で本文から取り直す。
 */
export async function fetchSourceParsed<T>(
  url: string,
  options: FetchSourceOptions,
  signal: AbortSignal,
  parse: (response: Response) => Promise<T>,
): Promise<T> {
  // 前回の ETag があるときだけ、内容が変わっていないかを尋ねる
  const cached = parsedSourceResults.get(url);
  const headers = cached
    ? { ...options.headers, "If-None-Match": cached.etag }
    : options.headers;
  const response = await requestSource(url, { ...options, headers }, signal);
  if (response.status === 304) {
    if (!cached) {
      throw new SourceHttpError(response.status, url);
    }
    return cached.parsed as T;
  }
  if (!response.ok) {
    throw new SourceHttpError(response.status, url);
  }

  // 解析が成功してからだけ覚える。失敗した本文は覚えず、次回に取り直す
  const parsed = await parse(response);
  const etag = response.headers.get("etag");
  if (etag) {
    parsedSourceResults.set(url, { etag, parsed });
  } else {
    parsedSourceResults.delete(url);
  }
  return parsed;
}

export async function fetchSourceText(
  url: string,
  options: FetchSourceOptions,
  signal: AbortSignal,
): Promise<string> {
  const response = await fetchSource(url, options, signal);
  return response.text();
}

/** 圧縮ファイルなど、文字ではないデータを取得する。 */
export async function fetchSourceBytes(
  url: string,
  options: FetchSourceOptions,
  signal: AbortSignal,
): Promise<Buffer> {
  const response = await fetchSource(url, options, signal);
  return Buffer.from(await response.arrayBuffer());
}

/** 応答の状態コードだけを調べる。404 などでも失敗にせず、そのまま返す。 */
export async function fetchSourceStatus(
  url: string,
  options: FetchSourceOptions,
  signal: AbortSignal,
): Promise<number> {
  const response = await requestSource(url, options, signal);
  return response.status;
}
