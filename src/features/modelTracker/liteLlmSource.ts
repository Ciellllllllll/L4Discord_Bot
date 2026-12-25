import { fetchSourceParsed } from "./fetchSourceJson.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { isOtherVendorModel, modelKey } from "./modelTrackerVendors.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

// LiteLLM（多数の AI API をまとめる OSS）が GitHub で公開している、モデルの価格表。
// コミュニティが新モデルを素早く追加するため、複数の会社をまとめて検知できる。
const LITELLM_PRICES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
// 2026年12月時点で約6.5MB。数年分の増加を見込んだ上限。
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

// 各社が直接提供している API の提供元名 → 会社 ID。
// bedrock や azure のように他社のモデルを配信している提供元は、会社の判定に使えないため読まない。
const FIRST_PARTY_PROVIDERS: Readonly<Record<string, string>> = {
  openai: "openai",
  anthropic: "anthropic",
  gemini: "google",
  xai: "xai",
  mistral: "mistral",
  deepseek: "deepseek",
  zai: "zai",
  moonshot: "moonshotai",
  minimax: "minimax",
  cohere: "cohere",
  cohere_chat: "cohere",
};

/**
 * 価格表（{ "xai/grok-5": { litellm_provider: "xai" }, ... }）を、追跡用の一覧に変換する。
 * キーは "gemini/gemini-4-neon" や "1024-x-1024/gpt-image-2" のように前置きが付くことがあるため、最後の "/" の後をモデル ID とする。
 */
export function parseLiteLlmModels(body: unknown): TrackedModel[] {
  if (!body || typeof body !== "object") {
    throw new Error("LiteLLM price list is not an object");
  }

  const entries: SourceModelEntry[] = [];
  const priceList = body as Record<string, { litellm_provider?: unknown }>;
  for (const [key, value] of Object.entries(priceList)) {
    const provider = value?.litellm_provider;
    const vendor = typeof provider === "string" ? FIRST_PARTY_PROVIDERS[provider] : undefined;
    if (!vendor) {
      continue;
    }
    // "ft:gpt-4.1-2025-04-14" は追加学習の料金で、新モデルではない（"openai/ft:..." の形もある）。
    const modelId = key.slice(key.lastIndexOf("/") + 1);
    if (modelId.startsWith("ft:")) {
      continue;
    }
    // 公式 API が他社のモデルも配信していることがあり、配信元の会社の新着として通知しないために除く。
    if (isOtherVendorModel(vendor, modelId)) {
      continue;
    }
    entries.push({ vendor, modelId, name: null, url: null });
  }

  // "grok-4-7-latest" は最新版を指す別名なので、本体（"grok-4-7"）も載っていれば除く
  const keys = new Set(entries.map(({ vendor, modelId }) => modelKey(vendor, modelId)));
  const uniqueEntries = entries.filter(({ vendor, modelId }) => (
    !modelId.endsWith("-latest")
    || !keys.has(modelKey(vendor, modelId.replace(/-latest$/, "")))
  ));
  return toTrackedModels("LiteLLM", uniqueEntries);
}

export const liteLlmSource: ModelTrackerSource = {
  id: "litellm",
  label: "LiteLLM 価格表",
  badge: "集約データ",
  isInfrequent: true,
  async fetchModels(signal) {
    const options = { maxResponseBytes: MAX_RESPONSE_BYTES };
    return fetchSourceParsed(LITELLM_PRICES_URL, options, signal, async (response) => (
      parseLiteLlmModels(await response.json())
    ));
  },
};
