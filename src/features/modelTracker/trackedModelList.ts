import type { TrackedModel } from "./modelTrackerTypes.js";
import { modelKey } from "./modelTrackerVendors.js";

// 同一モデル ID に複数の文脈が見つかったとき、誤検知判定へ渡す文脈の最大件数。
const MAX_DECISION_CONTEXTS = 5;
const DECISION_CONTEXT_SEPARATOR = "\n---\n";

// 情報源から読み取ったモデル1件。照合キーは toTrackedModels が作る。
export type SourceModelEntry = {
  vendor: string;
  modelId: string;
  name: string | null;
  url: string | null;
  isOldModel?: boolean;
  decisionContext?: string;
};

/** 同じモデル ID の複数箇所から得た文脈を、重複を除いて上限件数まで結合する。 */
export function mergeDecisionContext(
  existing: string | undefined,
  incoming: string | undefined,
): string | undefined {
  if (!incoming) {
    return existing;
  }
  if (!existing) {
    return incoming;
  }
  const parts = existing.split(DECISION_CONTEXT_SEPARATOR);
  if (parts.includes(incoming) || parts.length >= MAX_DECISION_CONTEXTS) {
    return existing;
  }
  return [...parts, incoming].join(DECISION_CONTEXT_SEPARATOR);
}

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
    const existing = models.get(key);
    if (!existing) {
      models.set(key, { key, ...entry });
      continue;
    }
    const mergedContext = mergeDecisionContext(existing.decisionContext, entry.decisionContext);
    if (mergedContext !== existing.decisionContext) {
      models.set(key, { ...existing, decisionContext: mergedContext });
    }
  }

  if (models.size === 0) {
    throw new Error(`${sourceName} model list is empty`);
  }
  return [...models.values()];
}
