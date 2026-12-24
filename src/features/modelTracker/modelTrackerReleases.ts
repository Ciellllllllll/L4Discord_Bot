import {
  createCandidateReleaseMatcher,
  INFERENCE_CODE_SOURCE_ID,
} from "./inferenceCodeSource.js";
import { INFERENCE_REPOSITORY_SOURCE_ID } from "./inferenceRepositorySource.js";
import {
  matchesNormalizedCodename,
  normalizeCodenameTarget,
  normalizePlainModelId,
} from "./modelIdText.js";
import type { NewModelGroup } from "./modelTrackerCards.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { OTHER_VENDOR_ID } from "./modelTrackerVendors.js";

// 版番号までの大まかな名前（"qwen-4"）を記録する情報源。
const APPROXIMATE_SOURCE_IDS = [INFERENCE_CODE_SOURCE_ID, INFERENCE_REPOSITORY_SOURCE_ID];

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

// 照合のたびに正規表現を回し直さないよう、公開済みモデルごとに変換済みの名前を1回だけ持つ。
type PreparedReleaseModel = {
  model: TrackedModel;
  normalizedTarget: string;
  normalizedTargetPlain: string;
  normalizedPlainId: string;
};

/**
 * LEAK で見つけたモデルと、公開されたモデルが同じかを調べる関数を、LEAK ごとに1つ作る。
 * 対応コードから見つけた名前は版番号までなので、正式名とは版と製品名で照合する。
 * ほかの情報源（クォータなど）の名前は正確なので、照合キーの一致だけを見る（"gemma-3-1b" と "gemma-3-4b" を混ぜないため）。
 * 版番号を読めないコードネームも、照合キーか記号を除いた名前だけで見る。版の照合は重く、数百件あるコードネームを
 * すべての公開済みモデルと比べると、その間 Bot のほかの処理が止まるため。
 */
function createLeakMatcher(leak: OpenLeak): (entry: PreparedReleaseModel) => boolean {
  const normalizedLeakId = normalizePlainModelId(leak.modelId);
  const matchesVendor = (model: TrackedModel) => (
    leak.vendor === OTHER_VENDOR_ID || model.vendor === leak.vendor
  );
  if (!APPROXIMATE_SOURCE_IDS.includes(leak.sourceId)) {
    if (leak.vendor !== OTHER_VENDOR_ID) {
      return ({ model }) => model.key === leak.key;
    }
    // 会社不明（other）の LEAK が実会社名で公開されたときも、記号を除いた完全一致で照合する
    return ({ model, normalizedPlainId }) => (
      model.key === leak.key || normalizedPlainId === normalizedLeakId
    );
  }
  const matchByVersion = createCandidateReleaseMatcher(leak.modelId);
  if (!matchByVersion) {
    // 推論ソフト由来のコードネームは記号を除いて照合し、数字を含む名前（"step5"）は別小数版（"Step-5.1"）やサイズ表記（"Flint-30B"）を除き前方一致も認める
    return ({ model, normalizedTarget, normalizedTargetPlain, normalizedPlainId }) => (
      model.key === leak.key
      || (
        matchesVendor(model)
        && (
          normalizedPlainId === normalizedLeakId
          || matchesNormalizedCodename(normalizedLeakId, normalizedTarget, normalizedTargetPlain)
        )
      )
    );
  }
  return ({ model }) => (
    model.key === leak.key || (matchesVendor(model) && matchByVersion(model.modelId))
  );
}

/**
 * LEAK として記録したモデルのうち、公開済みの一覧に載ったものを、正式公開の通知にまとめる。
 * 1つの LEAK に1通を作る。同じモデルが複数の LEAK に当てはまるときは、1通にまとめる。
 */
export function findReleasedLeaks(
  leaks: readonly OpenLeak[],
  results: readonly ReleaseSourceResult[],
): NewModelGroup[] {
  const preparedResults = results.map(({ source, models }) => ({
    source,
    entries: models.map((model) => {
      const normalizedTarget = normalizeCodenameTarget(model.modelId);
      return {
        model,
        normalizedTarget,
        normalizedTargetPlain: normalizedTarget.replace(/[.-]/g, ""),
        normalizedPlainId: normalizePlainModelId(model.modelId),
      };
    }),
  }));
  const groups: NewModelGroup[] = [];
  const groupByModelKey = new Map<string, NewModelGroup>();
  for (const leak of leaks) {
    const isReleaseOfLeak = createLeakMatcher(leak);
    for (const { source, entries } of preparedResults) {
      const released = entries.filter(isReleaseOfLeak).map(({ model }) => model);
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
        vendor: leak.vendor === OTHER_VENDOR_ID ? released[0]!.vendor : leak.vendor,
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
