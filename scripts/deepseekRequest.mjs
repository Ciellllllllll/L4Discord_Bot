import { setTimeout as sleep } from "node:timers/promises";

/** 再試行しても結果が変わらない失敗（認証エラーや出力上限など）。 */
export class PermanentError extends Error {}

/** レート制限とサーバー側の失敗だけを、再試行で直りうる失敗として扱う。 */
export function httpError(service, status, text) {
  const message = `${service} failed: ${status}\n${text}`;
  // GitHub はレート制限を 403 で返すことがあり、権限エラーとは本文でしか見分けられない
  return status === 429 || (status === 403 && /rate limit/i.test(text)) || status >= 500 ? new Error(message) : new PermanentError(message);
}

/**
 * 失敗したら delays の間隔で再試行する。PermanentError と、signal が中断されたあとは再試行しない。
 */
export async function withRetry(run, { delays = [5_000, 20_000], signal, label = "request" } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (error instanceof PermanentError || signal?.aborted || attempt >= delays.length) throw error;
      console.warn(`Retrying ${label} (${attempt + 1}/${delays.length}):`, error);
      try {
        await sleep(delays[attempt], undefined, { signal });
      } catch {
        // 待機中に締め切りが来たら、原因が分かるよう元の失敗を伝える
        throw error;
      }
    }
  }
}

/** items を最大 limit 件ずつ並行して処理し、元の順序で結果を返す。 */
export async function mapWithLimit(items, limit, run) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
