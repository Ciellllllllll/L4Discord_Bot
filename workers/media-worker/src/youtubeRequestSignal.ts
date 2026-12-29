import { AsyncLocalStorage } from "node:async_hooks";
import { raceWithSignal } from "./abortRace.js";

/** クライアント初期化中の通信 1 本ごとの期限。全体の初期化期限（15 秒）より短くする。 */
export const DEFAULT_INIT_REQUEST_TIMEOUT_MS = 5_000;

/** 本文を持てない応答のステータス。本文を読み取らずにそのまま返す。 */
const NO_BODY_STATUSES = new Set([101, 204, 205, 304]);

type YouTubeRequestContext = {
  signal: AbortSignal;
  /** クライアント初期化中だけ、通信 1 本ごとに付ける期限（ミリ秒） */
  requestTimeoutMs?: number;
};

const requestSignalStorage = new AsyncLocalStorage<YouTubeRequestContext>();

export type YouTubeFetchOptions = {
  fetchImpl?: typeof fetch;
};

// 呼び出しごとの AbortSignal を youtubei.js の fetch で参照できるよう、非同期コンテキストに保持する。
// クライアント生成時に fetch へタイムアウトを固定すると、使い回すクライアントの期限が
// 最初の呼び出しに縛られるため。
export function runWithYouTubeRequestSignal<T>(
  signal: AbortSignal,
  task: () => Promise<T>,
): Promise<T> {
  return requestSignalStorage.run({ signal }, task);
}

// クライアント初期化中だけ、全体の期限とは別に通信 1 本ごとの期限を付ける。
// 応答のない通信があっても、youtubei.js の代替処理で初期化を完遂できるようにするため。
export function runWithYouTubeInitRequestSignal<T>(
  initSignal: AbortSignal,
  initRequestTimeoutMs: number,
  task: () => Promise<T>,
): Promise<T> {
  return requestSignalStorage.run(
    { signal: initSignal, requestTimeoutMs: initRequestTimeoutMs },
    task,
  );
}

function combineSignals(signals: AbortSignal[]): AbortSignal | undefined {
  if (signals.length > 1) {
    return AbortSignal.any(signals);
  }
  return signals.length === 1 ? signals[0] : undefined;
}

// youtubei.js が使う fetch を作る。非同期コンテキストの AbortSignal と、youtubei.js が渡す signal の
// どちらかが abort したら通信を打ち切る。fetchImpl は呼び出し時に解決し、テストで差し替えられるようにする。
export function createYouTubeFetch(options: YouTubeFetchOptions = {}): typeof fetch {
  return async (input, init) => {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const context = requestSignalStorage.getStore();
    const signals: AbortSignal[] = [];
    if (context?.signal) {
      signals.push(context.signal);
    }
    if (init?.signal) {
      signals.push(init.signal);
    }

    // 初期化中以外は、本文を先読みせずに応答をそのまま返す。
    const requestTimeoutMs = context?.requestTimeoutMs;
    if (requestTimeoutMs === undefined) {
      const signal = combineSignals(signals);
      return await fetchImpl(input, {
        ...init,
        ...(signal ? { signal } : {}),
      });
    }

    // 初期化中の通信だけは、全体の初期化期限と別に短い個別の期限を付ける。
    // 応答が返らない通信や、ヘッダー後に本文が止まる通信で全体の期限を使い切り、
    // 代替処理へ進めなくなるのを防ぐため。本文を読み切るまでタイマーを残す。
    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      const error = new Error("YouTube initialization request timed out");
      error.name = "TimeoutError";
      timeoutController.abort(error);
    }, requestTimeoutMs);
    timer.unref();
    signals.push(timeoutController.signal);
    const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);

    try {
      const response = await fetchImpl(input, {
        ...init,
        signal,
      });
      if (NO_BODY_STATUSES.has(response.status) || response.body === null) {
        return response;
      }

      let body: ArrayBuffer;
      try {
        body = await raceWithSignal(response.arrayBuffer(), signal);
      } catch (error) {
        // 期限内に本文を読み切れなかったため、ストリームを破棄してから例外を伝える。
        void response.body.cancel().catch(() => undefined);
        throw error;
      }

      const headers = new Headers(response.headers);
      // arrayBuffer() はデコード済みのバイト列を返すため、元の本文と食い違う指定を除く。
      headers.delete("content-encoding");
      headers.delete("content-length");
      const rebuilt = new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
      // youtubei.js はエラーメッセージに response.url を含めるため、元の URL を引き継ぐ。
      Object.defineProperty(rebuilt, "url", { value: response.url });
      return rebuilt;
    } finally {
      clearTimeout(timer);
    }
  };
}
