import { BlockList, isIP } from "node:net";
import { raceWithSignal } from "./abortRace.js";

export type HostAddress = { address: string; family: number };

export type LookupHost = (
  hostname: string,
  options?: { signal?: AbortSignal },
) => Promise<HostAddress[]>;

// IPv6 は Global Unicast（2000::/3）だけを許可し、その中の予約サブレンジも拒否する。
// IPv4 と BlockList を分けるのは、::ffff:0:0/96 を混ぜると Node.js が IPv4 を
// IPv4 射影 IPv6 として扱い、すべての IPv4 を拒否してしまうため。
function createBlockedPublicHosts(): {
  ipv4: BlockList;
  ipv6Allowed: BlockList;
  ipv6Blocked: BlockList;
} {
  const ipv4 = new BlockList();
  const ipv6Allowed = new BlockList();
  const ipv6Blocked = new BlockList();
  const ipv4Ranges: Array<[string, number]> = [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ];
  const ipv6ReservedRanges: Array<[string, number]> = [
    ["2001::", 23],
    ["2001:db8::", 32],
    ["2002::", 16],
    ["3fff::", 20],
  ];
  for (const [network, prefix] of ipv4Ranges) {
    ipv4.addSubnet(network, prefix, "ipv4");
  }
  ipv6Allowed.addSubnet("2000::", 3, "ipv6");
  for (const [network, prefix] of ipv6ReservedRanges) {
    ipv6Blocked.addSubnet(network, prefix, "ipv6");
  }
  return { ipv4, ipv6Allowed, ipv6Blocked };
}

const blockedPublicHosts = createBlockedPublicHosts();

// ホスト名を小文字に揃え、IPv6 の角括弧と末尾のドットを除く。
function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

// 公開 URL に内部向けのホスト名やプライベート IP を使えないようにする。
// SSRF でメディア保存処理から内部ネットワークへアクセスされるのを防ぐ。
export function isBlockedPublicHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (host === "") {
    return true;
  }
  if (host === "localhost"
    || host.endsWith(".localhost")
    || host.endsWith(".local")
    || host.endsWith(".localdomain")
    || host.endsWith(".internal")
    || host.endsWith(".home.arpa")
    || host.endsWith(".lan")
    || host.endsWith(".test")) {
    return true;
  }
  const ipVersion = isIP(host);
  if (ipVersion === 4) {
    return blockedPublicHosts.ipv4.check(host, "ipv4");
  }
  if (ipVersion === 6) {
    return !blockedPublicHosts.ipv6Allowed.check(host, "ipv6")
      || blockedPublicHosts.ipv6Blocked.check(host, "ipv6");
  }
  return !host.includes(".");
}

type PublicHostResolution =
  | { status: "resolved"; addresses: HostAddress[] }
  | { status: "blocked" }
  | { status: "unavailable" };

function isLoopbackAddress(address: string): boolean {
  const host = normalizeHostname(address);
  const ipVersion = isIP(host);
  if (ipVersion === 4) {
    return host.startsWith("127.");
  }
  if (ipVersion === 6) {
    return host === "::1" || host === "0:0:0:0:0:0:0:1";
  }
  return false;
}

// 公開 URL のホストに内部・予約アドレスが 1 つでも含まれないか、DNS 解決結果で確認する。
// 文字列の検証だけでは 127.0.0.1.nip.io のような内部を指すホスト名を拒否できないため。
export async function resolvePublicHostAddresses(
  hostname: string,
  lookupHost: LookupHost,
  signal: AbortSignal,
  allowLoopbackForTest: boolean,
): Promise<PublicHostResolution> {
  const host = normalizeHostname(hostname);
  if (host === "" || isBlockedPublicHostname(host)) {
    return { status: "blocked" };
  }
  const ipVersion = isIP(host);
  if (ipVersion !== 0) {
    return { status: "resolved", addresses: [{ address: host, family: ipVersion }] };
  }
  try {
    const addresses = await raceWithSignal(lookupHost(host, { signal }), signal);
    if (addresses.length === 0) {
      return { status: "unavailable" };
    }
    if (!addresses.every(({ address }) => !isBlockedPublicHostname(address))) {
      // テスト用の自己署名 CA でローカル HTTPS サーバーへ接続するときだけ、
      // loopback に解決されたアドレスを許可する。本番の呼び出しでは常に拒否する。
      if (!allowLoopbackForTest || !addresses.every(({ address }) => isLoopbackAddress(address))) {
        return { status: "blocked" };
      }
    }
    return { status: "resolved", addresses };
  } catch {
    return { status: "unavailable" };
  }
}

export function validatePublicBaseUrl(
  baseUrl: string,
  allowedPublicOrigins?: ReadonlySet<string>,
): URL | null {
  let base: URL;
  try {
    base = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  } catch {
    return null;
  }
  if (base.protocol !== "https:") {
    return null;
  }
  if (base.username !== "" || base.password !== "") {
    return null;
  }
  if (isBlockedPublicHostname(base.hostname)) {
    return null;
  }
  if (allowedPublicOrigins && !allowedPublicOrigins.has(base.origin)) {
    return null;
  }
  return base;
}
