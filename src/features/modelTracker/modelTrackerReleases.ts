import { INFERENCE_CODE_SOURCE_ID, isReleaseOfCandidate } from "./inferenceCodeSource.js";
import type { NewModelGroup } from "./modelTrackerCards.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";

// LEAK として記録し、まだ正式公開を知らせていないモデル。
export type OpenLeak = {
  key: string;
  vendor: string;
  modelId: string;
  sourceId: string;
};

// 公開済みのモデルが載る情報源と、今回そこから取得した一覧。
export type ReleaseSourceResult = {
  source: Pick<ModelTrackerSource, "label">;
  models: readonly TrackedModel[];
};

/**
 * 公開されたモデルが、LEAK で見つけたモデルと同じか。
 * 対応コードから見つけた名前は版番号までなので、正式名とは版と製品名で照合する。
 * クォータの名前は正確なので、照合キーの一致だけを見る（"gemma-3-1b" と "gemma-3-4b" を混ぜないため）。
 */
function isReleaseOfLeak(leak: OpenLeak, model: TrackedModel): boolean {
  if (model.key === leak.key) {
    return true;
  }
  return leak.sourceId === INFERENCE_CODE_SOURCE_ID
    && model.vendor === leak.vendor
    && isReleaseOfCandidate(leak.modelId, model.modelId);
}

/**
 * LEAK として記録したモデルのうち、公開済みの一覧に載ったものを、正式公開の通知にまとめる。
 * 1つの LEAK に1通を作る。同じモデルが複数の LEAK に当てはまるときは、1通にまとめる。
 */
export function findReleasedLeaks(
  leaks: readonly OpenLeak[],
  results: readonly ReleaseSourceResult[],
): NewModelGroup[] {
  const groups: NewModelGroup[] = [];
  const groupByModelKey = new Map<string, NewModelGroup>();
  for (const leak of leaks) {
    for (const { source, models } of results) {
      const released = models.filter((model) => isReleaseOfLeak(leak, model));
      if (released.length === 0) {
        continue;
      }

      const existingGroup = released
        .map((model) => groupByModelKey.get(model.key))
        .find((group) => group !== undefined);
      if (existingGroup) {
        existingGroup.leakKeys.push(leak.key);
        break;
      }

      const group: NewModelGroup = {
        kind: "release",
        vendor: leak.vendor,
        sourceLabel: source.label,
        sourceBadge: "正式公開",
        models: released,
        leakKeys: [leak.key],
      };
      groups.push(group);
      released.forEach((model) => groupByModelKey.set(model.key, group));
      break;
    }
  }
  return groups;
}
