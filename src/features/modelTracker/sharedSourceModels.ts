import type { ModelTrackerSource, SharedSourceModels, TrackedModel } from "./modelTrackerTypes.js";

/**
 * 確認1回分の共有キャッシュを作る。同じ sourceId の取得は1回だけ行い、
 * 同時に呼ばれた場合も失敗した場合も、同じ Promise の結果を返す。
 */
export function createSharedSourceModels(): SharedSourceModels {
  const entries = new Map<string, Promise<TrackedModel[]>>();

  return {
    get(sourceId, fetch) {
      const existing = entries.get(sourceId);
      if (existing) {
        return existing;
      }
      const promise = fetch();
      entries.set(sourceId, promise);
      return promise;
    },
  };
}

/**
 * 確認1回分の情報源を、1つの共有キャッシュで取得する。
 * 同じ確認の中で取得した同じ ID の情報源の結果を、ほかの情報源から再利用できるようにする。
 */
export function fetchModelsWithSharedCache(
  sources: readonly ModelTrackerSource[],
  signal: AbortSignal,
  baselineStates: readonly boolean[],
): Promise<PromiseSettledResult<TrackedModel[]>[]> {
  const sharedModels = createSharedSourceModels();
  return Promise.allSettled(
    sources.map((source, index) => source.fetchModels(signal, baselineStates[index], sharedModels)),
  );
}

/** 取得結果を同じ確認の共有キャッシュへ登録し、ほかの情報源から再利用できるようにする。 */
export function shareSourceModels(source: ModelTrackerSource): ModelTrackerSource {
  return {
    ...source,
    fetchModels(signal, isBaselineDone, sharedModels) {
      if (!sharedModels) {
        return source.fetchModels(signal, isBaselineDone);
      }
      return sharedModels.get(
        source.id,
        () => source.fetchModels(signal, isBaselineDone, sharedModels),
      );
    },
  };
}
