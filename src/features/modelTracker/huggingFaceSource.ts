import { fetchSourceJson } from "./fetchSourceJson.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
// 組織ごとに、新しく作られた順に取得する件数。1分ごとの確認で取りこぼさない程度の数。
const RECENT_REPOSITORY_LIMIT = 50;

// 監視する公式アカウント（Hugging Face の組織名 → 会社 ID）。
// 中身が空のリポジトリや、利用申請が必要な（Gated）リポジトリも一覧に出るため、公開前に気付ける場合がある。
// 非公開のリポジトリは一覧に出ない。
const OFFICIAL_ORGANIZATIONS = [
  { organization: "openai", vendor: "openai" },
  { organization: "google", vendor: "google" },
  { organization: "meta-llama", vendor: "meta" },
  { organization: "mistralai", vendor: "mistral" },
  { organization: "deepseek-ai", vendor: "deepseek" },
  { organization: "Qwen", vendor: "qwen" },
  { organization: "zai-org", vendor: "zai" },
  { organization: "moonshotai", vendor: "moonshotai" },
  { organization: "MiniMaxAI", vendor: "minimax" },
  { organization: "CohereLabs", vendor: "cohere" },
  { organization: "xai-org", vendor: "xai" },
] as const;

// "-FP8" や "-GGUF" のような量子化・形式違いの版。同じモデルの別版なので通知しない。
const VARIANT_SUFFIX_PATTERN = /-(fp8|fp4|nvfp4|bf16|gguf|awq|gptq|int4|int8|mlx|bnb)(-|$)/i;

/** Hugging Face のリポジトリ一覧（[{ id: "Qwen/Qwen4-35B-A3B" }]）を、追跡用の一覧に変換する。 */
export function parseHuggingFaceRepositories(body: unknown, vendor: string): SourceModelEntry[] {
  if (!Array.isArray(body)) {
    throw new Error("Hugging Face model list is not an array");
  }

  const entries: SourceModelEntry[] = [];
  for (const item of body as { id?: unknown }[]) {
    if (typeof item?.id !== "string") {
      continue;
    }
    const modelId = item.id.slice(item.id.indexOf("/") + 1);
    if (VARIANT_SUFFIX_PATTERN.test(modelId)) {
      continue;
    }
    entries.push({ vendor, modelId, name: null, url: `https://huggingface.co/${item.id}` });
  }
  return entries;
}

export const huggingFaceSource: ModelTrackerSource = {
  id: "hugging-face",
  label: "Hugging Face",
  badge: "公開リポジトリ",
  stage: "release",
  async fetchModels(signal): Promise<TrackedModel[]> {
    // 組織ごとに順番に取得する（同時に大量のリクエストを送らないため）
    const entries: SourceModelEntry[] = [];
    for (const { organization, vendor } of OFFICIAL_ORGANIZATIONS) {
      const params = new URLSearchParams({
        author: organization,
        sort: "createdAt",
        direction: "-1",
        limit: String(RECENT_REPOSITORY_LIMIT),
      });
      const url = `https://huggingface.co/api/models?${params.toString()}`;
      const body = await fetchSourceJson(url, { maxResponseBytes: MAX_RESPONSE_BYTES }, signal);
      entries.push(...parseHuggingFaceRepositories(body, vendor));
    }
    return toTrackedModels("Hugging Face", entries);
  },
};
