import type { TrackedModel } from "./modelTrackerTypes.js";
import { modelKey } from "./modelTrackerVendors.js";

// 情報源から読み取ったモデル1件。照合キーは toTrackedModels が作る。
export type SourceModelEntry = {
  vendor: string;
  modelId: string;
  name: string | null;
  url: string | null;
  isOldModel?: boolean;
};

/**
 * 情報源から読み取ったモデルを、照合キーの重複を除いた一覧にする（どの情報源も最後にこれを通す）。
 * 空の一覧を正常として記録すると、次の取得で全モデルが新着扱いになるため、取得失敗として扱う。
 */
export function toTrackedModels(
  sourceName: string,
  entries: readonly SourceModelEntry[],
): TrackedModel[] {
  const models = new Map<string, TrackedModel>();
  for (const entry of entries) {
    const key = modelKey(entry.vendor, entry.modelId);
    if (!models.has(key)) {
      models.set(key, { key, ...entry });
    }
  }

  if (models.size === 0) {
    throw new Error(`${sourceName} model list is empty`);
  }
  return [...models.values()];
}
