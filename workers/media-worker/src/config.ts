import { isIP } from "node:net";

export const DEFAULT_WORKER_ADDR = "127.0.0.1:8788";
export const DEFAULT_VIDEO_DIR = "/data/adhd-videos";

export type BindAddress = {
  host: string;
  port: number;
};

export type MediaWorkerConfig = {
  bind: BindAddress;
  videoDir: string;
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

// healthcheck は待ち受けアドレスが何であっても loopback の health へ問い合わせる。
export function buildHealthcheckUrl(addr: string): string {
  const { port } = parseBindAddress(addr);
  return `http://127.0.0.1:${port}/health`;
}

export function readMediaWorkerConfig(env: NodeJS.ProcessEnv): MediaWorkerConfig {
  const addr = env.MEDIA_WORKER_ADDR?.trim() || DEFAULT_WORKER_ADDR;
  const bind = validateBindAddress(addr, isNonLoopbackAllowed(env.MEDIA_WORKER_ALLOW_NON_LOOPBACK));
  const videoDir = env.MEDIA_WORKER_VIDEO_DIR?.trim() || DEFAULT_VIDEO_DIR;
  return { bind, videoDir };
}
