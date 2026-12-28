import { removeElement, textContent } from "domutils";
import {
  parseHtml,
  selectElements,
  selectFirst,
  selectFirstText,
  type MarkupDocument,
  type MarkupElement,
} from "../../core/markup.js";
import type { SteamSearchItem } from "./steamFreeTypes.js";

export type SteamPagePrice =
  | { kind: "paid"; usd: number }
  | { kind: "free" }
  | { kind: "unknown" };

export type SteamPageRating = {
  label?: string;
  percent?: number;
  reviewCount?: number;
};

export type SteamPagePreview = {
  canonicalUrl: string;
  appid?: string;
  title: string;
  body: string;
  price: SteamPagePrice;
  rating: SteamPageRating;
  imageUrl?: string;
};

export type SearchResultsResponse = {
  success?: unknown;
  total_count?: unknown;
  results_html?: unknown;
};

export function normalizeAppid(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return /^\d+$/.test(trimmed) ? trimmed : null;
}

function parsePriceYen(raw: string): number | null {
  const normalized = raw.replace(/[,￥¥\s]/g, "");
  const match = normalized.match(/(\d+)/);
  if (!match) return /無料|free/i.test(raw) ? 0 : null;
  return Number(match[1]);
}

function normalizedText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function isOfficialSteamHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^www\./, "");
  return normalized === "steampowered.com"
    || normalized.endsWith(".steampowered.com")
    || normalized === "steamcommunity.com"
    || normalized.endsWith(".steamcommunity.com");
}

export function canonicalSteamUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return null;
    if (!isOfficialSteamHost(url.hostname)) return null;
    url.hostname = url.hostname.toLowerCase();
    url.port = "";
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith("utm_") || ["cc", "l", "ref", "snr", "clickthrough"].includes(key.toLowerCase())) {
        url.searchParams.delete(key);
      }
    }
    url.searchParams.sort();
    const path = url.pathname.replace(/\/+$/, "");
    url.pathname = `${path || ""}/`;
    return url.toString();
  } catch {
    return null;
  }
}

function parseUsdPrice(raw: string): SteamPagePrice {
  const normalized = normalizedText(raw);
  if (!normalized) return { kind: "unknown" };
  if (/free\s+to\s+play|free\s+access|^free$|無料/i.test(normalized)) {
    return { kind: "free" };
  }
  const matches = [...normalized.matchAll(/\$\s*([\d,]+(?:\.\d{1,2})?)/g)];
  const last = matches.at(-1)?.[1];
  if (!last) return { kind: "unknown" };
  const usd = Number(last.replace(/,/g, ""));
  if (usd === 0) return { kind: "free" };
  return Number.isFinite(usd) ? { kind: "paid", usd } : { kind: "unknown" };
}

function parseSteamRating(raw: string, label: string): SteamPageRating {
  const percentValue = raw.match(/(\d{1,3})\s*%/);
  const reviewCountValue = raw.match(/(?:of\s+the\s+|based\s+on\s+)([\d,]+)\s+user\s+reviews/i);
  const percent = percentValue ? Number(percentValue[1]) : undefined;
  const reviewCount = reviewCountValue ? Number(reviewCountValue[1]!.replace(/,/g, "")) : undefined;
  return {
    ...(label ? { label } : {}),
    ...(Number.isFinite(percent) ? { percent } : {}),
    ...(Number.isFinite(reviewCount) ? { reviewCount } : {}),
  };
}

function safeHttpsUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** ゲームの説明欄の文字を、見出しを除いて返す。ページ本体を変えないよう複製から取り除く */
function gameDescriptionText(document: MarkupDocument): string {
  const description = selectFirst(document, "#game_area_description")?.cloneNode(true);
  if (!description) {
    return "";
  }
  for (const heading of selectElements(description, "h1, h2, h3")) {
    removeElement(heading);
  }
  return textContent(description);
}

export function parseSteamPagePreviewHtml(html: string, canonicalUrl: string): SteamPagePreview {
  const document = parseHtml(html);
  const metaContent = (selector: string) => selectFirst(document, selector)?.attribs.content;
  const appid = normalizeAppid(canonicalUrl.match(/\/app\/(\d+)/i)?.[1]) ?? undefined;
  const title = normalizedText(
    selectFirstText(document, "#appHubAppName")
      || metaContent("meta[property='og:title']")
      || selectFirstText(document, "title"),
  ).replace(/\s+on\s+Steam$/i, "");
  const body = normalizedText(selectFirstText(document, ".game_description_snippet"))
    || normalizedText(gameDescriptionText(document))
    || normalizedText(metaContent("meta[property='og:description']") ?? "")
    || normalizedText(metaContent("meta[name='description']") ?? "")
    || "";
  const priceCandidates = [
    selectFirstText(document, ".discount_final_price"),
    selectFirstText(document, ".game_purchase_price"),
    selectFirstText(document, ".game_area_purchase_game .game_purchase_price"),
  ].map(normalizedText).filter(Boolean);
  const price = parseUsdPrice(priceCandidates[0] ?? "");
  const reviewRow = selectFirst(document, ".user_reviews_summary_row");
  const ratingTooltip = reviewRow?.attribs["data-tooltip-html"]
    ?? normalizedText(reviewRow ? textContent(reviewRow) : "");
  const ratingLabel = normalizedText(reviewRow ? selectFirstText(reviewRow, ".game_review_summary") : "");
  const imageUrl = safeHttpsUrl(metaContent("meta[property='og:image']"));
  return {
    canonicalUrl,
    ...(appid ? { appid } : {}),
    title: title || "Steamページ",
    body,
    price,
    rating: parseSteamRating(ratingTooltip, ratingLabel),
    ...(imageUrl ? { imageUrl } : {}),
  };
}

export function pageRequestUrl(canonicalUrl: string): string {
  const url = new URL(canonicalUrl);
  if (url.hostname.toLowerCase().endsWith("steampowered.com")) {
    url.searchParams.set("cc", "us");
    url.searchParams.set("l", "english");
  }
  return url.toString();
}

function parseSearchItem(row: MarkupElement): SteamSearchItem | null {
  const href = row.attribs.href ?? "";
  const appid = normalizeAppid(row.attribs["data-ds-appid"]) ?? normalizeAppid(href.match(/\/app\/(\d+)/)?.[1]);
  if (!appid) return null;
  const name = normalizedText(selectFirstText(row, ".title"));
  if (!name) return null;
  const discountBlock = selectFirst(row, ".discount_block");
  const discountRaw = normalizedText(
    selectFirstText(row, ".discount_pct") || selectFirstText(row, ".search_discount"),
  );
  const dataDiscount = Number(discountBlock?.attribs["data-discount"] ?? NaN);
  const discountPercent = Number.isFinite(dataDiscount)
    ? dataDiscount
    : Number(discountRaw.match(/-?(\d+)%/)?.[1] ?? NaN);
  const priceBlock = normalizedText(
    selectFirstText(row, ".search_price_discount_combined") || selectFirstText(row, ".search_price"),
  );
  const discountLabel = normalizedText(discountBlock?.attribs["aria-label"] ?? "");
  if (!priceBlock && !discountRaw && !discountLabel && !Number.isFinite(dataDiscount)) return null;
  const originalPriceBlock = normalizedText(selectFirstText(row, ".discount_original_price"));
  const finalPriceBlock = normalizedText(selectFirstText(row, ".discount_final_price"));
  const priceNumbers = [...priceBlock.matchAll(/[¥￥]\s*([\d,]+)/g)].map((m) => Number(m[1]!.replace(/,/g, "")));
  const hasFreePriceMarker = /free|無料/i.test(priceBlock) || /free|無料/i.test(discountLabel);
  const finalPrice = parsePriceYen(finalPriceBlock)
    ?? (hasFreePriceMarker ? 0 : priceNumbers.length > 1 ? priceNumbers[priceNumbers.length - 1]! : parsePriceYen(priceBlock));
  const originalPrice = parsePriceYen(originalPriceBlock)
    ?? (priceNumbers.length > 1
      ? priceNumbers[0]!
      : hasFreePriceMarker && priceNumbers.length > 0
        ? priceNumbers[0]!
        : null);
  return {
    appid,
    name,
    storeUrl: (href || `https://store.steampowered.com/app/${appid}/`).split("?")[0] ?? href,
    discountPercent: Number.isFinite(discountPercent) ? discountPercent : null,
    finalPrice,
    originalPrice,
    rawPriceText: priceBlock || discountLabel,
  };
}

// Steam検索の応答を商品一覧へ変換する。「該当なし」と「読み取り失敗」を区別し、失敗は例外にする。
export function parseSearchResults(response: SearchResultsResponse): SteamSearchItem[] {
  const { success, total_count: totalCount, results_html: resultsHtml } = response;
  if (success !== 1 || typeof totalCount !== "number" || typeof resultsHtml !== "string") {
    throw new Error("Steam search returned an unexpected response");
  }

  const items = selectElements(parseHtml(resultsHtml), "a.search_result_row")
    .map(parseSearchItem)
    .filter((item): item is SteamSearchItem => item !== null);
  if (totalCount > 0 && items.length === 0) {
    throw new Error("Steam search reported results but no valid items");
  }
  return items;
}
