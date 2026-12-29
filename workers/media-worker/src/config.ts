import { isIP } from "node:net";
import { isBlockedPublicHostname } from "./publicVideoUrl.js";

export const DEFAULT_WORKER_ADDR = "127.0.0.1:8788";
export const DEFAULT_VIDEO_DIR = "/data/adhd-videos";

export type BindAddress = {
  host: string;
  port: number;
};

export type MediaWorkerConfig = {
  bind: BindAddress;
  videoDir: string;
  allowedPublicOrigins?: ReadonlySet<string>;
};

// worker の待ち受けアドレス文字列を host と port に分ける。IPv6 は [::1]:8788 の形で書く。
export function parseBindAddress(addr: string): BindAddress {
  const trimmed = addr.trim();
  let host: string;
  let portText: string;
  if (trimmed.startsWith("[")) {
    const closing = trimmed.indexOf("]");
    if (closing < 0 || trimmed[closing + 1] !== ":") {
      throw new Error(`invalid worker address "${addr}"`);
    }
    host = trimmed.slice(1, closing);
    portText = trimmed.slice(closing + 2);
  } else {
    const separator = trimmed.lastIndexOf(":");
    if (separator < 0) {
      throw new Error("worker address must include a port");
    }
    host = trimmed.slice(0, separator);
    portText = trimmed.slice(separator + 1);
  }
  return { host, port: parsePort(portText) };
}

// ポートが 1〜65535 の10進整数だけであることを検証する。
export function parsePort(text: string): number {
  if (!/^\d+$/.test(text)) {
    throw new Error(`invalid port "${text}"`);
  }
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`invalid port "${text}"`);
  }
  return value;
}

export function isAllowedBindHost(host: string): boolean {
  if (host === "") {
    return true;
  }
  if (isIP(host) !== 0) {
    return true;
  }
  return /^[A-Za-z0-9.-]+$/.test(host);
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase();
  if (normalized === "localhost") {
    return true;
  }
  const ipVersion = isIP(normalized);
  if (ipVersion === 4) {
    return normalized.startsWith("127.");
  }
  if (ipVersion === 6) {
    return normalized === "::1" || normalized === "0:0:0:0:0:0:0:1";
  }
  return false;
}

// 既定では loopback だけへのバインドを許可し、環境変数で明示されたときだけ non-loopback を許す。
export function validateBindAddress(addr: string, allowNonLoopback: boolean): BindAddress {
  const { host, port } = parseBindAddress(addr);
  if (!isAllowedBindHost(host)) {
    throw new Error(`invalid worker host "${host}"`);
  }
  if (!allowNonLoopback) {
    if (host === "") {
      throw new Error("worker must bind to loopback only");
    }
    if (!isLoopbackHost(host)) {
      throw new Error("worker must bind to loopback only");
    }
  }
  return { host, port };
}

export function isNonLoopbackAllowed(value: string | undefined): boolean {
  const normalized = (value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

// 省略されていない IPv6 表記（0:0:0:0:0:0:0:0 など）でも比較できるよう、
// URL として正規化したホスト名から角括弧を除いて返す。
function normalizeIpv6Host(host: string): string {
  try {
    const hostname = new URL(`http://[${host}]/`).hostname;
    return hostname.slice(1, -1);
  } catch {
    return host;
  }
}

// healthcheck の候補 URL を作る。ワイルドカードの待ち受けアドレスだけを loopback に読み替え、
// 特定の IPv4 やホスト名はそのまま使う。IPv6 のホストは URL のため角括弧で囲む。
// :: では IPv6 が無効な環境で ::1 が使えないことがあるため、127.0.0.1 も候補に含める。
export function buildHealthcheckUrls(addr: string): string[] {
  const { host, port } = parseBindAddress(addr);
  const normalizedHost = host.includes(":") ? normalizeIpv6Host(host) : host;
  if (normalizedHost === "::") {
    return [`http://[::1]:${port}/health`, `http://127.0.0.1:${port}/health`];
  }
  let targetHost: string;
  if (normalizedHost === "" || normalizedHost === "0.0.0.0") {
    targetHost = "127.0.0.1";
  } else if (normalizedHost.includes(":")) {
    targetHost = `[${normalizedHost}]`;
  } else {
    targetHost = normalizedHost;
  }
  return [`http://${targetHost}:${port}/health`];
}

// 起動エラーのログには元の値（URL のパスワードなど）を出さないよう、項目番号と理由だけを返す。
function invalidAllowedPublicOriginError(index: number, reason: string): Error {
  return new Error(`MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS entry #${index + 1} is invalid: ${reason}`);
}

// MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS をカンマ区切りの https オリジンとして検証する。
// 未設定・空白だけなら制限なし（undefined）。空の項目（"," や末尾カンマなど）や
// https でない・パスや認証情報を含む・ワイルドカードや末尾ドット付きのホスト名・
// 予約 IP や内部向けホスト名の項目が 1 つでもあれば、起動時にエラーにして止める。
export function parseAllowedPublicOrigins(
  value: string | undefined,
): ReadonlySet<string> | undefined {
  const raw = (value ?? "").trim();
  if (raw === "") {
    return undefined;
  }
  const entries = raw.split(",").map((entry) => entry.trim());
  const origins = new Set<string>();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.length === 0) {
      throw invalidAllowedPublicOriginError(index, "empty entry");
    }
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw invalidAllowedPublicOriginError(index, "not a valid URL");
    }
    if (parsed.protocol !== "https:") {
      throw invalidAllowedPublicOriginError(index, "protocol must be https");
    }
    if (parsed.username !== "" || parsed.password !== "") {
      throw invalidAllowedPublicOriginError(index, "credentials are not allowed");
    }
    if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
      throw invalidAllowedPublicOriginError(index, "path, query, and fragment are not allowed");
    }
    if (
      parsed.hostname.includes("*") ||
      parsed.hostname.endsWith(".") ||
      isBlockedPublicHostname(parsed.hostname)
    ) {
      throw invalidAllowedPublicOriginError(index, "hostname is not a public host");
    }
    origins.add(parsed.origin);
  }
  return origins;
}

export function readMediaWorkerConfig(env: NodeJS.ProcessEnv): MediaWorkerConfig {
  const addr = env.MEDIA_WORKER_ADDR?.trim() || DEFAULT_WORKER_ADDR;
  const bind = validateBindAddress(addr, isNonLoopbackAllowed(env.MEDIA_WORKER_ALLOW_NON_LOOPBACK));
  const videoDir = env.MEDIA_WORKER_VIDEO_DIR?.trim() || DEFAULT_VIDEO_DIR;
  const allowedPublicOrigins = parseAllowedPublicOrigins(env.MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS);
  return {
    bind,
    videoDir,
    ...(allowedPublicOrigins ? { allowedPublicOrigins } : {}),
  };
}
