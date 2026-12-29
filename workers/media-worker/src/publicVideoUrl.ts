import { request as httpsRequest } from "node:https";
import {
  resolvePublicHostAddresses,
  validatePublicBaseUrl,
  type HostAddress,
  type LookupHost,
} from "./publicHostGuard.js";

export { isBlockedPublicHostname } from "./publicHostGuard.js";
export { validatePublicBaseUrl } from "./publicHostGuard.js";
export type { HostAddress, LookupHost } from "./publicHostGuard.js";

export type VerificationResponse = {
  status: number;
  ok: boolean;
  headers: { get: (name: string) => string | null };
  cancel: () => Promise<void>;
};

export type VerificationRequest = {
  method?: string;
  headers?: Record<string, string>;
};

// 公開確認全体のタイムアウトと、呼び出し元の中断をまとめた中断信号を作る。
function createVerificationTimeout(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const error = new Error("public video verification timed out");
    error.name = "TimeoutError";
    controller.abort(error);
  }, timeoutMs);
  timer.unref();
  const signal = parentSignal
    ? AbortSignal.any([controller.signal, parentSignal])
    : controller.signal;
  return {
    signal,
    clear: () => {
      clearTimeout(timer);
    },
  };
}

export function youtubeVideoPublicUrl(
  baseUrl: string,
  videoId: string,
  allowedPublicOrigins?: ReadonlySet<string>,
): string | null {
  const base = validatePublicBaseUrl(baseUrl, allowedPublicOrigins);
  if (!base) {
    return null;
  }
  try {
    return new URL(`${encodeURIComponent(videoId)}.mp4`, base).toString();
  } catch {
    return null;
  }
}

export function isMp4ContentType(contentType: string | null): boolean {
  return contentType?.split(";", 1)[0].trim().toLowerCase() === "video/mp4";
}

// 差し替え用の fetch でリクエストを送り、確認に必要な応答の形へ揃える。
function requestWithFetcher(
  fetcher: typeof fetch,
  mediaUrl: string,
  init: VerificationRequest,
  signal: AbortSignal,
): Promise<VerificationResponse> {
  // リダイレクトを追うと内部アドレスへ誘導され得るため、手動扱いにして 3xx を拒否する。
  return fetcher(mediaUrl, { ...init, redirect: "manual", signal }).then((response) => ({
    status: response.status,
    ok: response.ok,
    headers: { get: (name: string) => response.headers.get(name) },
    cancel: async () => {
      await response.body?.cancel().catch(() => undefined);
    },
  }));
}

// 確認リクエストの既定ヘッダを作り、指定されたヘッダで大文字小文字を無視して上書きする。
function buildRequestHeaders(overrides?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    "user-agent": "node",
    accept: "*/*",
  };
  for (const [name, value] of Object.entries(overrides ?? {})) {
    const lowered = name.toLowerCase();
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === lowered) {
        delete headers[existing];
      }
    }
    headers[name] = value;
  }
  return headers;
}

// 公開 IP と確認したアドレスへ接続を固定する。https.request はリダイレクトを自動で追わない。
// TLS の証明書検証と SNI は元のホスト名のまま行われる。
export function requestPinnedAddress(
  mediaUrl: string,
  init: VerificationRequest,
  addresses: HostAddress[],
  signal: AbortSignal,
  ca?: string,
): Promise<VerificationResponse> {
  return new Promise((resolve, reject) => {
    const pinnedAddress = addresses[0];
    if (!pinnedAddress) {
      reject(new Error("no pinned address"));
      return;
    }
    const request = httpsRequest(new URL(mediaUrl), {
      method: init.method,
      headers: buildRequestHeaders(init.headers),
      signal,
      ...(ca === undefined ? {} : { ca }),
      // Node.js 22 は autoSelectFamily で lookup に all: true を渡し、全アドレスの配列を求める。
      // 配列を返さないと接続前に型エラーで失敗するため、options.all を見て返し方を変える。
      lookup: (_hostname, lookupOptions, callback) => {
        if (lookupOptions && typeof lookupOptions === "object" && lookupOptions.all) {
          (callback as (error: null, result: HostAddress[]) => void)(
            null,
            addresses.map((entry) => ({ address: entry.address, family: entry.family })),
          );
          return;
        }
        (callback as (error: null, address: string, family: number) => void)(
          null,
          pinnedAddress.address,
          pinnedAddress.family,
        );
      },
    }, (response) => {
      response.on("error", () => undefined);
      const status = response.statusCode ?? 0;
      const headers = response.headers;
      response.destroy();
      resolve({
        status,
        ok: status >= 200 && status < 300,
        headers: {
          get: (name: string) => {
            const value = headers[name.toLowerCase()];
            if (Array.isArray(value)) {
              return value.join(", ");
            }
            return value ?? null;
          },
        },
        cancel: async () => undefined,
      });
    });
    request.on("error", reject);
    request.end();
  });
}

export type VerifyPublicVideoOptions = {
  mediaUrl: string;
  fetcher?: typeof fetch;
  timeoutMs: number;
  expectedSize: number;
  lookupHost: LookupHost;
  signal?: AbortSignal;
  publicVerifyCa?: string;
  allowedPublicOrigins?: ReadonlySet<string>;
};

// 保存した動画の URL が外部から公開視聴できるか、DNS 解決と HEAD・先頭 Range で確認する。
export async function verifyPublicVideo(
  options: VerifyPublicVideoOptions,
): Promise<{ status: "cached"; mediaUrl: string } | { status: "fallback"; reason: string }> {
  const {
    mediaUrl,
    fetcher,
    timeoutMs,
    expectedSize,
    lookupHost,
    signal,
    publicVerifyCa,
    allowedPublicOrigins,
  } = options;
  if (!validatePublicBaseUrl(mediaUrl, allowedPublicOrigins)) {
    return { status: "fallback", reason: "public_host_blocked" };
  }
  const { hostname } = new URL(mediaUrl);
  const timeout = createVerificationTimeout(timeoutMs, signal);
  try {
    const resolution = await resolvePublicHostAddresses(
      hostname,
      lookupHost,
      timeout.signal,
      publicVerifyCa !== undefined,
    );
    if (resolution.status !== "resolved") {
      return {
        status: "fallback",
        reason: resolution.status === "blocked" ? "public_host_blocked" : "public_unavailable",
      };
    }
    const { addresses } = resolution;
    const send = (init: VerificationRequest): Promise<VerificationResponse> => (
      fetcher
        ? requestWithFetcher(fetcher, mediaUrl, init, timeout.signal)
        : requestPinnedAddress(mediaUrl, init, addresses, timeout.signal, publicVerifyCa)
    );
    // HEAD と先頭1バイトの Range 確認を並列に送り、公開確認の往復を1回分に短縮する。
    // リダイレクトを追うと内部アドレスへ誘導され得るため、手動扱いにして 3xx を拒否する。
    const [headResult, rangeResult] = await Promise.allSettled([
      send({ method: "HEAD" }),
      send({ headers: { Range: "bytes=0-0" } }),
    ]);
    const cancelSettled = async (
      result: PromiseSettledResult<VerificationResponse>,
    ): Promise<void> => {
      if (result.status === "fulfilled") {
        await result.value.cancel().catch(() => undefined);
      }
    };
    if (headResult.status === "rejected") {
      await cancelSettled(rangeResult);
      return { status: "fallback", reason: "public_unavailable" };
    }
    const head = headResult.value;
    await head.cancel().catch(() => undefined);
    if (!head.ok) {
      await cancelSettled(rangeResult);
      return { status: "fallback", reason: `public_http_${head.status}` };
    }
    if (!isMp4ContentType(head.headers.get("content-type"))) {
      await cancelSettled(rangeResult);
      return { status: "fallback", reason: "invalid_public_content_type" };
    }
    if (head.headers.get("accept-ranges")?.toLowerCase() !== "bytes") {
      await cancelSettled(rangeResult);
      return { status: "fallback", reason: "public_byte_ranges_unavailable" };
    }
    if (rangeResult.status === "rejected") {
      return { status: "fallback", reason: "public_range_unavailable" };
    }
    const range = rangeResult.value;
    await range.cancel().catch(() => undefined);
    if (range.status !== 206) {
      return { status: "fallback", reason: `public_range_http_${range.status}` };
    }
    if (!isMp4ContentType(range.headers.get("content-type"))) {
      return { status: "fallback", reason: "invalid_public_content_type" };
    }
    const match = /^bytes 0-0\/([1-9]\d*)$/i.exec(range.headers.get("content-range")?.trim() ?? "");
    const total = match ? Number(match[1]) : NaN;
    if (!Number.isSafeInteger(total) || total <= 0) {
      return { status: "fallback", reason: "invalid_public_content_range" };
    }
    if (total !== expectedSize) {
      return { status: "fallback", reason: "public_size_mismatch" };
    }
    return { status: "cached", mediaUrl };
  } finally {
    timeout.clear();
  }
}
