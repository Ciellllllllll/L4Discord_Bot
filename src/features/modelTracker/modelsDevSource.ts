import { fetchSourceParsed } from "./fetchSourceJson.js";
import { findKnownVendorId, isOtherVendorModel } from "./modelTrackerVendors.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

const MODELS_DEV_URL = "https://models.dev/api.json";
// 2026年12月時点で約7MB。数年分の増加を見込んだ上限。
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

// models.dev は配信元（提供会社）ごとにモデルを並べている。
// alibaba や nvidia のように他社のモデルも配信している配信元は、会社の判定に使えないため読まない。
const FIRST_PARTY_PROVIDERS = [
  "openai",
  "anthropic",
  "google",
  "xai",
  "meta",
  "mistral",
  "deepseek",
  "zai",
  "moonshotai",
  "minimax",
  "cohere",
] as const;

type ModelsDevModel = {
  name?: unknown;
};

/** models.dev（AI モデルの公開データベース）の一覧を、追跡用のモデル一覧に変換する。 */
export function parseModelsDevModels(body: unknown): TrackedModel[] {
  if (!body || typeof body !== "object") {
    throw new Error("models.dev response is not an object");
  }

  const entries: SourceModelEntry[] = [];
  for (const providerId of FIRST_PARTY_PROVIDERS) {
    const provider = (body as Record<string, { models?: unknown } | undefined>)[providerId];
    const providerModels = provider?.models;
    if (!providerModels || typeof providerModels !== "object") {
      continue;
    }

    const vendor = findKnownVendorId(providerId) ?? providerId;
    const modelsById = providerModels as Record<string, ModelsDevModel>;
    for (const [modelId, model] of Object.entries(modelsById)) {
      // "kimi/kimi-k3" のように "/" を含む ID は、他社のモデルの配信なので除く。
      // "/" が無くても、openai の "qwen3-asr-1-7b" のように、名前から他社のものと分かれば除く。
      if (modelId.includes("/") || isOtherVendorModel(vendor, modelId)) {
        continue;
      }
      const name = typeof model?.name === "string" ? model.name : null;
      const url = `https://models.dev/models/${providerId}/${modelId}`;
      entries.push({ vendor, modelId, name, url });
    }
  }
  return toTrackedModels("models.dev", entries);
}

export const modelsDevSource: ModelTrackerSource = {
  id: "models-dev",
  label: "models.dev",
  badge: "集約データ",
  isInfrequent: true,
  async fetchModels(signal) {
    const options = { maxResponseBytes: MAX_RESPONSE_BYTES };
    return fetchSourceParsed(MODELS_DEV_URL, options, signal, async (response) => (
      parseModelsDevModels(await response.json())
    ));
  },
};
