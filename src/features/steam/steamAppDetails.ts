import type { SteamPriceOverview, SteamStoreFetchOptions } from "./steamFreeTypes.js";
import { appdetailsSingleErrorLogFields, SteamHttpError } from "./steamErrors.js";

export const APPDETAILS_URL = "https://store.steampowered.com/api/appdetails";
const APPDETAILS_PRICE_BATCH_SIZE = 10;
const APPDETAILS_PRICE_FILTER = "price_overview";

type PriceLoggerLike = {
  warn: (obj: unknown, message?: string) => void;
};

type PriceFetchDeps = {
  log: PriceLoggerLike;
  fetchJsonLimited: (url: string, options: SteamStoreFetchOptions) => Promise<unknown>;
};

function appDetailsPriceUrl(appids: string[]): string {
  return `${APPDETAILS_URL}?appids=${appids.join(",")}&filters=${APPDETAILS_PRICE_FILTER}&cc=jp&l=japanese`;
}

export function normalizePriceOverview(raw: unknown): SteamPriceOverview | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const po = (raw as { price_overview?: unknown }).price_overview;
  if (!po || typeof po !== "object" || Array.isArray(po)) return null;
  const p = po as Record<string, unknown>;
  return {
    currency: typeof p.currency === "string" ? p.currency : undefined,
    initial: typeof p.initial === "number" ? p.initial : undefined,
    final: typeof p.final === "number" ? p.final : undefined,
    discountPercent: typeof p.discount_percent === "number" ? p.discount_percent : undefined,
    discountExpiration: typeof p.discount_expiration === "number"
      ? p.discount_expiration
      : undefined,
    initialFormatted: typeof p.initial_formatted === "string" ? p.initial_formatted : undefined,
    finalFormatted: typeof p.final_formatted === "string" ? p.final_formatted : undefined,
  };
}

// filters=price_overview の応答をappidごとの価格情報へ変換する。
// 値が null のappidは取得に成功したが価格情報がないもの、missingAppids は応答に含まれず再取得が必要なもの。
function parsePriceOverviewResponse(
  appids: string[],
  response: unknown,
): { priceOverviews: Map<string, SteamPriceOverview | null>; missingAppids: string[] } {
  const priceOverviews = new Map<string, SteamPriceOverview | null>();
  const missingAppids: string[] = [];
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return { priceOverviews, missingAppids: [...appids] };
  }
  const record = response as Record<string, unknown>;
  for (const appid of appids) {
    if (!Object.prototype.hasOwnProperty.call(record, appid)) {
      missingAppids.push(appid);
      continue;
    }
    const entry = record[appid];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      missingAppids.push(appid);
      continue;
    }
    const { success, data } = entry as { success?: unknown; data?: unknown };
    if (success === false) {
      // 無効なappidや配信停止のアプリは価格なしとして扱う。
      priceOverviews.set(appid, null);
      continue;
    }
    if (success !== true) {
      missingAppids.push(appid);
      continue;
    }
    if (Array.isArray(data)) {
      // 無料プレイのアプリは price_overview を持たず、data が空配列で返る。
      priceOverviews.set(appid, null);
      continue;
    }
    if (!data || typeof data !== "object") {
      missingAppids.push(appid);
      continue;
    }
    priceOverviews.set(appid, normalizePriceOverview(data));
  }
  return { priceOverviews, missingAppids };
}

async function fetchSinglePriceOverview(
  appid: string,
  options: SteamStoreFetchOptions,
  deps: PriceFetchDeps,
): Promise<{ resolved: boolean; priceOverview: SteamPriceOverview | null }> {
  const url = appDetailsPriceUrl([appid]);
  const json = await deps.fetchJsonLimited(url, options);
  const parsed = parsePriceOverviewResponse([appid], json);
  if (parsed.missingAppids.includes(appid)) {
    return { resolved: false, priceOverview: null };
  }
  return { resolved: true, priceOverview: parsed.priceOverviews.get(appid) ?? null };
}

// Steamのappdetailsは filters=price_overview を付けたときだけ複数appidを受け付ける。
// 10件ずつ価格だけを取得し、失敗・欠落したappidは個別取得へフォールバックする。
export async function fetchPriceOverviewsBatch(
  uniqueAppids: string[],
  options: SteamStoreFetchOptions,
  deps: PriceFetchDeps,
): Promise<Map<string, SteamPriceOverview | null>> {
  const out = new Map<string, SteamPriceOverview | null>();
  if (uniqueAppids.length === 0) return out;

  // 10件ずつのチャンクに分けてバッチ取得する。
  const chunks: string[][] = [];
  for (let offset = 0; offset < uniqueAppids.length; offset += APPDETAILS_PRICE_BATCH_SIZE) {
    chunks.push(uniqueAppids.slice(offset, offset + APPDETAILS_PRICE_BATCH_SIZE));
  }

  const batchResults = await Promise.allSettled(
    chunks.map(async (chunk) => {
      const url = appDetailsPriceUrl(chunk);
      try {
        const json = await deps.fetchJsonLimited(url, options);
        return { chunk, json };
      } catch (err) {
        throw { chunk, err };
      }
    }),
  );

  // バッチの結果を集め、個別取得が必要なappidを記録する。
  const fallbackAppids: string[] = [];
  for (const result of batchResults) {
    if (result.status === "fulfilled") {
      const parsed = parsePriceOverviewResponse(result.value.chunk, result.value.json);
      for (const [appid, priceOverview] of parsed.priceOverviews) {
        out.set(appid, priceOverview);
      }
      fallbackAppids.push(...parsed.missingAppids);
      continue;
    }
    const reason = result.reason as { chunk?: unknown; err?: unknown };
    const error = reason.err ?? result.reason;
    if (options.signal?.aborted) throw options.signal.reason ?? error;
    if (error instanceof SteamHttpError && error.status === 403) throw error;
    deps.log.warn(
      { appids: reason.chunk, ...appdetailsSingleErrorLogFields(error) },
      "steam appdetails price batch failed",
    );
    if (Array.isArray(reason.chunk)) {
      const chunkAppids = reason.chunk.filter((value): value is string => typeof value === "string");
      fallbackAppids.push(...chunkAppids);
    }
  }

  if (fallbackAppids.length === 0) return out;

  // バッチで欠落・失敗したappidだけを個別に取り直す。
  const fallbackResults = await Promise.allSettled(
    fallbackAppids.map(async (appid) => {
      try {
        const result = await fetchSinglePriceOverview(appid, options, deps);
        return { appid, ...result };
      } catch (err) {
        throw { appid, err };
      }
    }),
  );
  for (const result of fallbackResults) {
    if (result.status === "fulfilled") {
      if (result.value.resolved) out.set(result.value.appid, result.value.priceOverview);
      continue;
    }
    const reason = result.reason as { appid?: unknown; err?: unknown };
    const error = reason.err ?? result.reason;
    if (options.signal?.aborted) throw options.signal.reason ?? error;
    if (error instanceof SteamHttpError && error.status === 403) throw error;
    deps.log.warn(
      { appid: reason.appid, ...appdetailsSingleErrorLogFields(error) },
      "steam appdetails price fallback failed",
    );
  }
  return out;
}
