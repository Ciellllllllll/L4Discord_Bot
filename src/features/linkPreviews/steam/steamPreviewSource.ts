import { buildSteamClientOpenUrl } from "../../../core/clientOpenUrl.js";
import type { PreviewDocument, PreviewTextPart } from "../shared/previewDocument.js";
import {
  compactText,
  ensureScheme,
  hasBareUrlBoundary as hasBoundary,
  QUOTED_TRIM_TAIL_CHARS,
  stripUrlTail as sharedStripUrlTail,
} from "../shared/urlUtils.js";
import {
  canonicalSteamUrl,
  isOfficialSteamHost,
  type SteamPagePreview,
} from "../../steam/steamStoreParsing.js";

const STEAM_URL_HINT_PATTERN = /(?:steampowered|steamcommunity)\.com/iu;
const STEAM_DOMAIN_PATTERN = /(?:steampowered|steamcommunity)\.com/giu;
const STEAM_SCHEME_PATTERN = /^https?:\/\/$/iu;

export type SteamReplyTarget = {
  canonicalUrl: string;
  appid?: string;
};

function stripUrlTail(value: string): string {
  return sharedStripUrlTail(value, QUOTED_TRIM_TAIL_CHARS);
}

export function parseSteamUrl(value: string): SteamReplyTarget | null {
  const originalUrl = stripUrlTail(String(value || ""));
  if (!originalUrl) return null;
  try {
    const parsed = new URL(ensureScheme(originalUrl));
    if (parsed.protocol !== "https:" || !isOfficialSteamHost(parsed.hostname)) return null;
    const canonicalUrl = canonicalSteamUrl(parsed.toString());
    if (!canonicalUrl) return null;
    return {
      canonicalUrl,
      ...(canonicalUrl.match(/\/app\/(\d+)/i)?.[1] ? { appid: canonicalUrl.match(/\/app\/(\d+)/i)![1] } : {}),
    };
  } catch {
    return null;
  }
}

// 元の正規表現 `[a-z\d-]`（i・u フラグ付き）と同じラベル文字を判定する。`ſ` と `K` も含む。
function isSteamUrlLabelCode(code: number): boolean {
  return (code >= 0x30 && code <= 0x39)
    || (code >= 0x41 && code <= 0x5a)
    || (code >= 0x61 && code <= 0x7a)
    || code === 0x2d
    || code === 0x017f
    || code === 0x212a;
}

// 元の正規表現 `[^\s<>\u3000]` の終端になる文字を判定する。
function isSteamUrlPathStopCode(code: number): boolean {
  return code === 0x3c
    || code === 0x3e
    || (code >= 0x09 && code <= 0x0d)
    || code === 0x20
    || code === 0xa0
    || code === 0x1680
    || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028
    || code === 0x2029
    || code === 0x202f
    || code === 0x205f
    || code === 0x3000
    || code === 0xfeff;
}

// Steam ドメインの手前にあるラベル列とスキームをさかのぼり、URL の開始位置を求める。
// ラベル列は `(?:[a-z\d-]+\.)*` に一致する最長の並びにする。
function findSteamUrlStart(source: string, domainStart: number): number {
  let start = domainStart;
  while (start > 0 && source[start - 1] === ".") {
    let labelStart = start - 1;
    while (labelStart > 0 && isSteamUrlLabelCode(source.charCodeAt(labelStart - 1))) {
      labelStart -= 1;
    }
    if (labelStart === start - 1) {
      break;
    }
    start = labelStart;
  }

  if (start >= 8 && STEAM_SCHEME_PATTERN.test(source.slice(start - 8, start))) {
    return start - 8;
  }
  if (start >= 7 && STEAM_SCHEME_PATTERN.test(source.slice(start - 7, start))) {
    return start - 7;
  }
  return start;
}

export function extractSteamLinks(content: string): string[] {
  const links: string[] = [];
  const source = String(content || "");

  // Steam ドメインを含まない文章は、URL を探索せずに空で返す。
  if (!STEAM_URL_HINT_PATTERN.test(source)) {
    return links;
  }

  let consumedUntil = 0;
  for (const match of source.matchAll(STEAM_DOMAIN_PATTERN)) {
    const domainStart = match.index ?? 0;
    if (domainStart < consumedUntil) {
      continue;
    }

    // Steam ドメインの直後にパスが続くものだけを URL として扱う。
    const domainEnd = domainStart + match[0].length;
    const pathStart = domainEnd + 1;
    if (source[domainEnd] !== "/" || pathStart >= source.length) {
      continue;
    }
    if (isSteamUrlPathStopCode(source.charCodeAt(pathStart))) {
      continue;
    }

    // 開始位置からパスの終わりまでを、1 件の一致として切り出す。
    const start = findSteamUrlStart(source, domainStart);
    let end = pathStart;
    while (end < source.length && !isSteamUrlPathStopCode(source.charCodeAt(end))) {
      end += 1;
    }
    consumedUntil = end;

    const raw = source.slice(start, end);
    if (!hasBoundary(source, start, raw)) {
      continue;
    }
    const value = stripUrlTail(raw);
    if (value && parseSteamUrl(value)) {
      links.push(value);
    }
  }
  return links;
}

export function collectSteamReplyTargets(links: readonly string[]): SteamReplyTarget[] {
  const targets: SteamReplyTarget[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    const target = parseSteamUrl(link);
    if (!target || seen.has(target.canonicalUrl)) continue;
    seen.add(target.canonicalUrl);
    targets.push(target);
    if (targets.length >= 5) break;
  }
  return targets;
}

function usableExchangeRate(value: number | null): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 50 && value < 300 ? value : null;
}

function pricePart(preview: SteamPagePreview, exchangeRate: number | null): PreviewTextPart {
  if (preview.price.kind === "free") {
    return { text: "無料" };
  }
  if (preview.price.kind !== "paid") return { text: "不明" };
  const usd = `$${preview.price.usd.toFixed(2)}`;
  const rate = usableExchangeRate(exchangeRate);
  if (rate === null) return { text: `${usd}（為替未取得）` };
  const yen = Math.round(preview.price.usd * rate).toLocaleString("ja-JP");
  return { text: `¥${yen}円 (${usd})` };
}

function ratingParts(preview: SteamPagePreview): PreviewTextPart[] {
  const label = preview.rating.label || "不明";
  const parts: PreviewTextPart[] = [{ text: label, ...(preview.rating.label ? { translationKey: "rating" } : {}) }];
  if (typeof preview.rating.percent === "number") parts.push({ text: ` - ${preview.rating.percent}%` });
  if (typeof preview.rating.reviewCount === "number") parts.push({ text: `（${preview.rating.reviewCount.toLocaleString("ja-JP")}件）` });
  return parts;
}

export function steamPreviewToDocument(preview: SteamPagePreview, exchangeRate: number | null): PreviewDocument {
  const title = preview.title || "Steamページ";
  const lines = [
    { parts: [{ text: title, strong: true }] },
    ...(preview.body
      ? [{ parts: [] }, { parts: [{ text: compactText(preview.body, 3_000), translationKey: "body" }] }]
      : [{ parts: [{ text: "本文: 不明" }] }]),
    { parts: [] },
    { prefix: "価格: ", parts: [pricePart(preview, exchangeRate)] },
    { prefix: "評価: ", parts: ratingParts(preview) },
  ];
  return {
    version: 1,
    source: "steam",
    url: preview.canonicalUrl,
    openLabel: "ブラウザで閲覧",
    ...(preview.appid ? {
      secondaryAction: { label: "Steam Clientで開く", url: buildSteamClientOpenUrl(preview.appid) },
    } : {}),
    blocks: [
      {
        type: "text",
        id: "summary",
        lines,
      },
      ...(preview.imageUrl ? [{
        type: "media" as const,
        id: "image",
        items: [{ url: preview.imageUrl, description: `${title} image` }],
      }] : []),
    ],
  };
}
