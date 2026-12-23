import { fetchWithLimits } from "../../core/http/fetchWithLimits.js";

const REQUEST_TIMEOUT_MS = 30_000;

type FetchSourceOptions = {
  maxResponseBytes: number;
  headers?: Record<string, string>;
};

/**
 * 情報源を取得する。応答の大きさに上限を設け、異常に大きい応答でメモリを使い切らないようにする。
 * API キーはヘッダーで渡す（URL に入れると、エラーのログにキーが残るため）。
 */
async function fetchSource(
  url: string,
  options: FetchSourceOptions,
  signal: AbortSignal,
): Promise<Response> {
  const response = await fetchWithLimits(
    url,
    { headers: options.headers },
    {
      timeoutMs: REQUEST_TIMEOUT_MS,
      maxResponseBytes: options.maxResponseBytes,
      outerSignal: signal,
    },
  );
  if (!response.ok) {
    throw new Error(`model tracker source responded with HTTP ${response.status}: ${url}`);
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

export async function fetchSourceText(
  url: string,
  options: FetchSourceOptions,
  signal: AbortSignal,
): Promise<string> {
  const response = await fetchSource(url, options, signal);
  return response.text();
}
