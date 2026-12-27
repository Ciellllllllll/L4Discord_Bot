import type { CoreDeps } from "../../core/deps.js";
import { createCandidateReleaseMatcher } from "./inferenceCodeSource.js";
import { INFERENCE_REPOSITORY_SOURCE_ID } from "./inferenceRepositorySource.js";
import {
  createRejectedCandidateCache,
  type RejectedCandidateCache,
} from "./modelTrackerDecisionFilter.js";
import {
  notifyRecordedModels,
  type RecordedModels,
} from "./modelTrackerNotificationFlow.js";
import { PostgresModelTrackerRepository } from "./modelTrackerRepository.js";
import { createModelTrackerSources } from "./modelTrackerSources.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { fetchModelsWithSharedCache } from "./sharedSourceModels.js";

export type ModelTrackerWatcherDeps = Pick<CoreDeps, "config" | "log" | "client" | "mainPgPool">;

export type ModelTrackerWatcherController = {
  stop(): Promise<void>;
};

// 公式の発表より早く気付けるよう、1分ごとに確認する。
const SCAN_INTERVAL_MS = 60 * 1000;
// 間隔を長くする情報源（isInfrequent）は、それぞれ10回に1回（10分ごと）だけ確認する。
const INFREQUENT_SCAN_EVERY = 10;
// 全情報源がそろってから通知するため、1つの遅れで通知が止まらないよう、待つ時間を区切る。
const SOURCE_TIMEOUT_MS = 20 * 1000;
// 起動直後は他の初期化処理が重なるため、少し待ってから最初の確認をする。
const START_DELAY_MS = 30 * 1000;

/**
 * 今回の確認で使う情報源を選ぶ。scanIndex は、起動してから何回目の確認か（0始まり）。
 * 間隔を長くする情報源は応答が大きいものが多いので、メモリと通信が1回に集中しないよう、
 * 並び順に1つずつ別の回へ割り当て、10回に分けて確認する。
 */
export function selectSourcesForScan(
  sources: readonly ModelTrackerSource[],
  scanIndex: number,
): ModelTrackerSource[] {
  const infrequentSources = sources.filter((source) => source.isInfrequent);
  const dueSources = new Set(infrequentSources.filter((_, i) => (
    i % INFREQUENT_SCAN_EVERY === scanIndex % INFREQUENT_SCAN_EVERY
  )));
  return sources.filter((source) => !source.isInfrequent || dueSources.has(source));
}

type RecordFetchedModelsParams = {
  ctx: Pick<CoreDeps, "log">;
  repo: PostgresModelTrackerRepository;
  sources: readonly ModelTrackerSource[];
  results: readonly PromiseSettledResult<TrackedModel[]>[];
  baselineStates: readonly boolean[];
  previousLeakKeys: ReadonlySet<string>;
  rejectedCache: RejectedCandidateCache;
};

type RecordSingleSourceParams = {
  ctx: Pick<CoreDeps, "log">;
  repo: PostgresModelTrackerRepository;
  source: ModelTrackerSource;
  result: PromiseSettledResult<TrackedModel[]>;
  isBaselineDone: boolean;
  failedReleaseSourceIds: readonly string[];
  batchedModels: Map<string, TrackedModel[]> | null;
  previousLeakKeys: ReadonlySet<string>;
  rejectedCache: RejectedCandidateCache;
  recorded: RecordedModels;
};

// 全情報源がベースライン済みなら記録を1回の INSERT にまとめ、失敗時は null を返して逐次記録へ戻す。
async function tryRecordBaselinedSourcesBatch(
  params: Pick<
    RecordFetchedModelsParams,
    "ctx" | "repo" | "sources" | "results" | "baselineStates" | "rejectedCache"
  >,
): Promise<Map<string, TrackedModel[]> | null> {
  if (!params.baselineStates.every(Boolean)) {
    return null;
  }
  const batchEntries = params.sources.flatMap((source, index) => {
    const result = params.results[index]!;
    const models = result.status === "rejected"
      ? []
      : result.value.filter((model) => !params.rejectedCache.has(source.id, model));
    const modelsToRecord = models.filter((model) => source.stage === "leak" || !model.isOldModel);
    return modelsToRecord.length > 0 ? [{ sourceId: source.id, models: modelsToRecord }] : [];
  });
  if (batchEntries.length === 0) {
    return null;
  }
  return await params.repo.recordBaselinedSourceModelsBatch(batchEntries).catch((err) => {
    params.ctx.log.warn({ err }, "model tracker batch record failed");
    return null;
  });
}

// 初回の LEAK 記録で公開済みの印を付けるキーを集める。
function collectBaselineReleasedKeys(
  source: ModelTrackerSource,
  models: readonly TrackedModel[],
  oldModels: readonly TrackedModel[],
  isBaselineDone: boolean,
): string[] {
  if (isBaselineDone || source.stage !== "leak") {
    return [];
  }
  const baselineCodenameKeys = source.id === INFERENCE_REPOSITORY_SOURCE_ID
    ? models
      .filter((model) => createCandidateReleaseMatcher(model.modelId) === null)
      .map((model) => model.key)
    : [];
  return [...new Set([...oldModels.map((model) => model.key), ...baselineCodenameKeys])];
}

// 2回目以降の LEAK で新しく公開済みと分かった古いモデルに公開済みの印を付ける。
async function markOldLeakModelsReleased(
  ctx: Pick<CoreDeps, "log">,
  repo: PostgresModelTrackerRepository,
  sourceId: string,
  oldModels: readonly TrackedModel[],
  previousLeakKeys: ReadonlySet<string>,
): Promise<void> {
  // 以前から通知済みの LEAK（previousLeakKeys）は、正式公開の返信を待っているため印を付けない
  const oldKeysToMark = oldModels
    .map((model) => model.key)
    .filter((key) => !previousLeakKeys.has(key));
  if (oldKeysToMark.length === 0) {
    return;
  }
  try {
    await repo.markReleased(oldKeysToMark);
  } catch (markError) {
    ctx.log.warn(
      { err: markError, sourceId },
      "model tracker could not mark old LEAK models released",
    );
  }
}

// 情報源1件分の取得結果を記録し、recorded の各配列・集合へ反映する。
async function recordSingleSourceResult(params: RecordSingleSourceParams): Promise<void> {
  const {
    ctx,
    repo,
    source,
    result,
    isBaselineDone,
    failedReleaseSourceIds,
    batchedModels,
    previousLeakKeys,
    rejectedCache,
    recorded,
  } = params;

  if (result.status === "rejected") {
    ctx.log.warn(
      { err: result.reason, sourceId: source.id },
      "model tracker source fetch failed",
    );
    return;
  }

  // 件数に上限のある一覧では、1件消えると、範囲の外にあった古いモデルが入ってくる。
  // 初回のほかは、古いモデルを記録も通知もしない（公開済みの印を付けるための照合には使う）。
  // 発表前の情報源の古いモデルは、照合用の一覧から後で外れても新着にならないよう、記録だけをする
  const models = isBaselineDone
    ? result.value.filter((model) => !rejectedCache.has(source.id, model))
    : result.value;
  for (const model of models) {
    if (!model.decisionContext && !model.isOldModel) {
      recorded.structuredModelKeys.add(model.key);
    }
  }
  const recentModels = models.filter((model) => !model.isOldModel);
  const oldModels = models.filter((model) => model.isOldModel);

  try {
    // 公開側の情報源が1つでも失敗した回は、LEAK の初回記録を次の回へ回し、
    // 既存モデルが「正式公開」として誤通知されるのを防ぐ
    if (source.stage === "leak" && !isBaselineDone && failedReleaseSourceIds.length > 0) {
      ctx.log.warn(
        { sourceId: source.id, failedReleaseSourceIds },
        "model tracker leak baseline deferred because a release source failed",
      );
      return;
    }

    const shouldRecordOldModels = !isBaselineDone || source.stage === "leak";
    const modelsToRecord = shouldRecordOldModels ? models : recentModels;
    // 初回の LEAK 記録では、既に公開済みと分かっているモデルと推論ソフト由来のコードネームに
    // 公開済みの印を付けてから初回完了を保存する（印付け失敗時は次回もう一度初回としてやり直す）
    const releasedKeysOnBaseline = collectBaselineReleasedKeys(source, models, oldModels, isBaselineDone);
    const addedModels = batchedModels
      ? batchedModels.get(source.id) ?? []
      : await repo.recordSourceModels(
        source.id, modelsToRecord, isBaselineDone, releasedKeysOnBaseline,
      );
    const newModels = addedModels.filter((model) => !model.isOldModel);
    recorded.newModels.push({ source, models: newModels });

    if (isBaselineDone && source.stage === "leak" && oldModels.length > 0) {
      await markOldLeakModelsReleased(ctx, repo, source.id, oldModels, previousLeakKeys);
    }
    if (source.stage === "release" && isBaselineDone) {
      recorded.releases.push({ source, models: recentModels });
      recorded.baselineReleases.push({ source, models: oldModels });
    } else if (source.stage === "release") {
      recorded.baselineReleases.push({ source, models });
    }
  } catch (err) {
    ctx.log.warn({ err, sourceId: source.id }, "model tracker source record failed");
  }
}

/**
 * 情報源ごとに取得結果を記録し、新しいモデルを集める。
 * 取得や記録に失敗した情報源は、その情報源だけを飛ばし、次の確認でやり直す。
 */
async function recordFetchedModels(params: RecordFetchedModelsParams): Promise<RecordedModels> {
  const recorded: RecordedModels = {
    newModels: [], releases: [], baselineReleases: [], structuredModelKeys: new Set(),
  };
  const failedReleaseSourceIds = params.sources
    .filter(
      (source, index) => (
        source.stage === "release"
        && params.baselineStates[index]
        && params.results[index]!.status === "rejected"
      ),
    )
    .map(({ id }) => id);
  const batchedModels = await tryRecordBaselinedSourcesBatch(params);

  for (let i = 0; i < params.sources.length; i += 1) {
    await recordSingleSourceResult({
      ctx: params.ctx,
      repo: params.repo,
      source: params.sources[i]!,
      result: params.results[i]!,
      isBaselineDone: params.baselineStates[i]!,
      failedReleaseSourceIds,
      batchedModels,
      previousLeakKeys: params.previousLeakKeys,
      rejectedCache: params.rejectedCache,
      recorded,
    });
  }
  return recorded;
}

/**
 * 渡された情報源を確認し、どの情報源でもまだ見ていなかったモデルを通知する。
 * 情報源の順に記録するので、同じモデルが同時に複数の情報源に出ても、通知は1回だけになる。
 * allSources は、今回は確認しないものも含む、すべての情報源。別の回に見つけた LEAK の照合に使う。
 */
export async function scanModelTracker(
  ctx: ModelTrackerWatcherDeps,
  signal: AbortSignal,
  sources: readonly ModelTrackerSource[],
  allSources: readonly ModelTrackerSource[],
  rejectedCache: RejectedCandidateCache = createRejectedCandidateCache(),
  repo: PostgresModelTrackerRepository = new PostgresModelTrackerRepository(ctx.mainPgPool),
): Promise<void> {
  // 初回の記録が済んでいるかを先に調べ、情報源側（ChatGPT の欠け検知など）にも渡す
  const baselineStates = await Promise.all(sources.map((source) => repo.hasBaseline(source.id)));

  // すべての情報源を同時に取得する。1つが失敗しても、他の情報源の結果は使う。
  // 同じ確認の中で取得済みの公開モデル一覧などは、共有キャッシュを通じて再利用する
  const fetchSignal = AbortSignal.any([signal, AbortSignal.timeout(SOURCE_TIMEOUT_MS)]);
  const results = await fetchModelsWithSharedCache(sources, fetchSignal, baselineStates);
  if (signal.aborted) {
    return;
  }

  // 記録したモデルは次の確認で新着にならない。記録した後に失敗しないよう、通知先を先に読む。
  // 以前からあった LEAK も、今回記録するものと区別できるように、記録する前に読む
  const setting = await repo.getSetting(ctx.config.GUILD_ID);
  const leakSourceIds = allSources.filter(({ stage }) => stage === "leak").map(({ id }) => id);
  const previousLeaks = await repo.listOpenLeaks(leakSourceIds);
  const previousLeakKeys = new Set(previousLeaks.map(({ key }) => key));
  const recorded = await recordFetchedModels({
    ctx,
    repo,
    sources,
    results,
    baselineStates,
    previousLeakKeys,
    rejectedCache,
  });

  // 記録したが、まだ知らせていない新着モデル。残ったものは記録を消し、次の確認で新着に戻す
  const unsentModelKeys = new Set(
    recorded.newModels.flatMap(({ models }) => models.map((model) => model.key)),
  );
  try {
    // 今回初めて記録した LEAK だけを取り出す
    const newLeaks = (await repo.listOpenLeaks(leakSourceIds))
      .filter(({ key }) => !previousLeakKeys.has(key));
    const openLeaks = { previousLeaks, newLeaks };
    await notifyRecordedModels({
      ctx,
      repo,
      signal,
      setting,
      recorded,
      openLeaks,
      unsentModelKeys,
      rejectedCache,
    });
    if (unsentModelKeys.size > 0) {
      await repo.forgetModels([...unsentModelKeys]);
      ctx.log.warn(
        { modelCount: unsentModelKeys.size },
        "model tracker notification will be retried",
      );
    }
  } catch (error) {
    // 途中で止まっても、知らせていないモデルを失わないようにしてから、元のエラーを伝える
    try {
      await repo.forgetModels([...unsentModelKeys]);
    } catch (err) {
      ctx.log.warn(
        { err, modelKeys: [...unsentModelKeys] },
        "model tracker could not reset unsent models",
      );
    }
    throw error;
  }
}

/** 定期確認を始める。stop() は、実行中の確認を中断して終わるのを待つ。 */
export function startModelTrackerWatcher(
  ctx: ModelTrackerWatcherDeps,
): ModelTrackerWatcherController {
  const sources = createModelTrackerSources(ctx.config, ctx.log);
  const rejectedCache = createRejectedCandidateCache();
  // ベースライン済みの情報源は増えるだけなので、確認のたびに作り直さず同じリポジトリで覚える
  const repo = new PostgresModelTrackerRepository(ctx.mainPgPool);
  // 実行中の確認。1つの中断用の部品を使い回すと、通信のたびに関連付けがたまってメモリが増え続けるため、
  // 確認ごとに新しく作る
  let currentScan: { abortController: AbortController; done: Promise<void> } | null = null;
  let scanIndex = 0;

  // 前回の確認が終わっていなければ、今回は飛ばす（同じモデルを二重に処理しないため）
  const run = () => {
    if (currentScan) {
      return;
    }
    const scanSources = selectSourcesForScan(sources, scanIndex);
    scanIndex += 1;
    const abortController = new AbortController();
    const done = scanModelTracker(
      ctx,
      abortController.signal,
      scanSources,
      sources,
      rejectedCache,
      repo,
    )
      .catch((err) => {
        if (!abortController.signal.aborted) {
          ctx.log.warn({ err }, "model tracker scan failed");
        }
      })
      .finally(() => {
        currentScan = null;
      });
    currentScan = { abortController, done };
  };

  const startTimer = setTimeout(run, START_DELAY_MS);
  const intervalTimer = setInterval(run, SCAN_INTERVAL_MS);
  ctx.log.debug(
    { intervalMs: SCAN_INTERVAL_MS, sourceIds: sources.map((source) => source.id) },
    "model tracker watcher started",
  );

  return {
    async stop() {
      clearTimeout(startTimer);
      clearInterval(intervalTimer);
      currentScan?.abortController.abort();
      await currentScan?.done;
    },
  };
}
