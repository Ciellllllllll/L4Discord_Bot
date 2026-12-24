import { fetchSourceJson } from "./fetchSourceJson.js";
import { findKnownVendorId, normalizeExtraVendor } from "./modelTrackerVendors.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

type OpenRouterModel = {
  id?: unknown;
  name?: unknown;
};

/**
 * OpenRouter のモデル一覧（キー不要の公開 API）を、追跡用のモデル一覧に変換する。
 * ID は "google/gemini-4-neon" の形で、"/" の前が会社。
 */
export function parseOpenRouterModels(body: unknown): TrackedModel[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) {
    throw new Error("OpenRouter model list has no data array");
  }

  const entries: SourceModelEntry[] = [];
  for (const item of data as OpenRouterModel[]) {
    if (typeof item?.id !== "string") {
      continue;
    }
    // "~google/gemini-helium-latest" は最新版を指す別名なので除く。
    if (item.id.startsWith("~")) {
      continue;
    }

    // ":free" や ":batch" は同じモデルの料金違いなので、付加部分を外して1件にまとめる。
    const id = item.id.split(":")[0]!;
    const slashIndex = id.indexOf("/");
    if (slashIndex <= 0) {
      continue;
    }
    const author = id.slice(0, slashIndex).toLowerCase();

    // 表示名は "Google: Gemini 4 Neon" の形なので、会社名の部分を外す。
    const name = typeof item.name === "string" ? item.name.replace(/^[^:]+:\s*/, "") : null;
    entries.push({
      vendor: findKnownVendorId(author) ?? normalizeExtraVendor(author),
      modelId: id.slice(slashIndex + 1),
      name,
      url: `https://openrouter.ai/${id}`,
    });
  }
  return toTrackedModels("OpenRouter", entries);
}

export const openRouterSource: ModelTrackerSource = {
  id: "openrouter",
  label: "OpenRouter",
  badge: "集約データ",
  stage: "release",
  async fetchModels(signal) {
    const options = { maxResponseBytes: MAX_RESPONSE_BYTES };
    const body = await fetchSourceJson(OPENROUTER_MODELS_URL, options, signal);
    return parseOpenRouterModels(body);
  },
};
