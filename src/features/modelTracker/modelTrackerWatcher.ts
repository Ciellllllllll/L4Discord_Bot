import type { CoreDeps } from "../../core/deps.js";
import {
  createCandidateReleaseMatcher,
  INFERENCE_CODE_SOURCE_ID,
} from "./inferenceCodeSource.js";
import { INFERENCE_REPOSITORY_SOURCE_ID } from "./inferenceRepositorySource.js";
import { groupNewModels } from "./modelTrackerCards.js";
import {
  createRejectedCandidateCache,
  filterModelsWithDecisionsApi,
  type RejectedCandidateCache,
} from "./modelTrackerDecisionFilter.js";
import { findNotificationChannel, sendGroup } from "./modelTrackerNotifier.js";
import {
  PostgresModelTrackerRepository,
  type ModelTrackerSetting,
} from "./modelTrackerRepository.js";
import {
  findReleasedLeaks,
  type OpenLeak,
  type ReleaseSourceResult,
} from "./modelTrackerReleases.js";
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

// 1つの情報源から、今回の確認で得たモデル。
type SourceModels = { source: ModelTrackerSource; models: TrackedModel[] };

// 取得結果を記録して、用途ごとに分けたもの。
type RecordedModels = {
  // どの情報源でもまだ見ていなかったモデル
  newModels: SourceModels[];
  // 公開済みの一覧（LEAK の照合に使う）。今公開されたとは言えないもの（いつ公開されたか分からない
  // 初めて取得した一覧と、以前から公開されていたモデル）は、知らせないように baselineReleases へ分ける
  releases: ReleaseSourceResult[];
  baselineReleases: ReleaseSourceResult[];
  // 今回の確認で、構造化ソース（decisionContext なし）からも確認されたモデルのキー
  structuredModelKeys: Set<string>;
};

/**
 * 情報源ごとに取得結果を記録し、新しいモデルを集める。
 * 取得や記録に失敗した情報源は、その情報源だけを飛ばし、次の確認でやり直す。
 */
async function recordFetchedModels(
  ctx: Pick<CoreDeps, "log">,
  repo: PostgresModelTrackerRepository,
  sources: readonly ModelTrackerSource[],
  results: readonly PromiseSettledResult<TrackedModel[]>[],
  baselineStates: readonly boolean[],
  previousLeakKeys: ReadonlySet<string>,
  rejectedCache: RejectedCandidateCache,
): Promise<RecordedModels> {
  const recorded: RecordedModels = {
    newModels: [], releases: [], baselineReleases: [], structuredModelKeys: new Set(),
  };
  const failedReleaseSourceIds = sources
    .filter(
      (source, index) => (
        source.stage === "release"
        && baselineStates[index]
        && results[index]!.status === "rejected"
      ),
    )
    .map(({ id }) => id);
  // 全情報源がベースライン済みなら記録を1回の INSERT にまとめ、失敗時は逐次記録へ戻す
  let batchedModels: Map<string, TrackedModel[]> | null = null;
  if (baselineStates.every(Boolean)) {
    const batchEntries = sources.flatMap((source, index) => {
      const result = results[index]!;
      const models = result.status === "rejected"
        ? []
        : result.value.filter((model) => !rejectedCache.has(source.id, model));
      const modelsToRecord = models.filter((model) => source.stage === "leak" || !model.isOldModel);
      return modelsToRecord.length > 0 ? [{ sourceId: source.id, models: modelsToRecord }] : [];
    });
    if (batchEntries.length > 0) {
      batchedModels = await repo.recordBaselinedSourceModelsBatch(batchEntries).catch((err) => {
        ctx.log.warn({ err }, "model tracker batch record failed");
        return null;
      });
    }
  }
  for (let i = 0; i < sources.length; i += 1) {
    const source = sources[i]!;
    const result = results[i]!;
    if (result.status === "rejected") {
      ctx.log.warn(
        { err: result.reason, sourceId: source.id },
        "model tracker source fetch failed",
      );
      continue;
    }

    // 件数に上限のある一覧では、1件消えると、範囲の外にあった古いモデルが入ってくる。
    // 初回のほかは、古いモデルを記録も通知もしない（公開済みの印を付けるための照合には使う）。
    // 発表前の情報源の古いモデルは、照合用の一覧から後で外れても新着にならないよう、記録だけをする
    const isBaselineDone = baselineStates[i]!;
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
        continue;
      }
      const shouldRecordOldModels = !isBaselineDone || source.stage === "leak";
      const modelsToRecord = shouldRecordOldModels ? models : recentModels;
      // 初回の LEAK 記録では、既に公開済みと分かっているモデルと推論ソフト由来のコードネームに
      // 公開済みの印を付けてから初回完了を保存する（印付け失敗時は次回もう一度初回としてやり直す）
      let releasedKeysOnBaseline: string[] = [];
      if (!isBaselineDone && source.stage === "leak") {
        const baselineCodenameKeys = source.id === INFERENCE_REPOSITORY_SOURCE_ID
          ? models
            .filter((model) => createCandidateReleaseMatcher(model.modelId) === null)
            .map((model) => model.key)
          : [];
        releasedKeysOnBaseline = [
          ...new Set([...oldModels.map((model) => model.key), ...baselineCodenameKeys]),
        ];
      }
      const addedModels = batchedModels
        ? batchedModels.get(source.id) ?? []
        : await repo.recordSourceModels(
          source.id, modelsToRecord, isBaselineDone, releasedKeysOnBaseline,
        );
      const newModels = addedModels.filter((model) => !model.isOldModel);
      recorded.newModels.push({ source, models: newModels });
      // 2回目以降の LEAK で新しく公開済みと分かった古いモデルには印を付ける。
      // 以前から通知済みの LEAK（previousLeakKeys）は、正式公開の返信を待っているため印を付けない
      if (isBaselineDone && source.stage === "leak" && oldModels.length > 0) {
        const oldKeysToMark = oldModels
          .map((model) => model.key)
          .filter((key) => !previousLeakKeys.has(key));
        if (oldKeysToMark.length > 0) {
          try {
            await repo.markReleased(oldKeysToMark);
          } catch (markError) {
            ctx.log.warn(
              { err: markError, sourceId: source.id },
              "model tracker could not mark old LEAK models released",
            );
          }
        }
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
  const recorded = await recordFetchedModels(
    ctx,
    repo,
    sources,
    results,
    baselineStates,
    previousLeakKeys,
    rejectedCache,
  );

  // 記録したが、まだ知らせていない新着モデル。残ったものは記録を消し、次の確認で新着に戻す
  const unsentModelKeys = new Set(
    recorded.newModels.flatMap(({ models }) => models.map((model) => model.key)),
  );
  try {
    // 今回初めて記録した LEAK だけを取り出す
    const newLeaks = (await repo.listOpenLeaks(leakSourceIds))
      .filter(({ key }) => !previousLeakKeys.has(key));
    const openLeaks = { previousLeaks, newLeaks };
    await notifyRecordedModels(
      ctx,
      repo,
      signal,
      setting,
      recorded,
      openLeaks,
      unsentModelKeys,
      rejectedCache,
    );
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

// まだ正式公開を知らせていない LEAK を、以前からあったものと、今回初めて記録したものに分けたもの。
type OpenLeaks = { previousLeaks: OpenLeak[]; newLeaks: OpenLeak[] };

/**
 * 記録した結果から、新着と正式公開を通知する。知らせ終えたモデルは unsentModelKeys から除く。
 * setting が無い（通知先が未設定の）ときは、送らずに、知らせ終えたものとして扱う。
 */
async function notifyRecordedModels(
  ctx: ModelTrackerWatcherDeps,
  repo: PostgresModelTrackerRepository,
  signal: AbortSignal,
  setting: ModelTrackerSetting | null,
  recorded: RecordedModels,
  { previousLeaks, newLeaks }: OpenLeaks,
  unsentModelKeys: Set<string>,
  rejectedCache: RejectedCandidateCache,
): Promise<void> {
  // LEAK で見つけたモデルが公開済みの一覧に載ったら、新着ではなく「正式公開」として知らせる。
  // 初めて取得した一覧に載っていたものと、以前から公開されていたものは、知らせずに印だけ付ける。
  // 今回初めて記録した LEAK が公開済みの一覧に載っていたら、公開の後に届いた情報なので、同じく印だけ付ける
  const alreadyReleased = [
    ...findReleasedLeaks(previousLeaks, recorded.baselineReleases),
    ...findReleasedLeaks(newLeaks, [...recorded.baselineReleases, ...recorded.releases]),
  ];
  const alreadyReleasedKeys = alreadyReleased.flatMap(({ leakKeys }) => leakKeys);
  await repo.markReleased(alreadyReleasedKeys);
  // 公開済みと確定して印を付けたモデルは、後続の審査中に中断されても DB から消さない
  alreadyReleasedKeys.forEach((key) => unsentModelKeys.delete(key));
  // 版番号で照合する LEAK は、両方の一覧に当てはまることがある。印を付けたものは、もう知らせない
  const unreleasedLeaks = previousLeaks.filter(({ key }) => !alreadyReleasedKeys.includes(key));
  const releaseGroups = findReleasedLeaks(unreleasedLeaks, recorded.releases);

  // 正式公開は、印を付けるまで次の確認でも見つかるため、新着としての送り直しは要らない。
  // 公開済みの印を付けたばかりの LEAK も、今回初めて記録したものであれば新着に入っているので除く
  const releasedKeys = new Set([
    ...alreadyReleasedKeys,
    ...releaseGroups.flatMap(({ models, leakKeys }) => [
      ...models.map((model) => model.key),
      ...leakKeys,
    ]),
  ]);

  // テキスト抽出系の新着候補を重複抑止より先に Gemini Decisions API で審査し、
  // 誤検知を DB から消してから他ソースとの重複判定を行う（未審査の誤検知が本物を抑止するのを防ぐ）。
  // 同一スキャン内の構造化ソース（公式 API 等）でも確認済みのモデルは審査を免除する
  const decisionCandidates = recorded.newModels
    .map(({ source, models }) => ({
      source,
      models: models.filter((model) => (
        !releasedKeys.has(model.key) && !recorded.structuredModelKeys.has(model.key)
      )),
    }))
    .filter(({ models }) => models.length > 0);
  const rejectedKeys = new Set<string>();
  if (decisionCandidates.length > 0) {
    const decidedRejected = await filterModelsWithDecisionsApi(
      ctx,
      signal,
      decisionCandidates,
      rejectedCache,
    );
    if (signal.aborted) {
      return;
    }
    if (decidedRejected.size > 0) {
      await repo.forgetModels([...decidedRejected]);
      decidedRejected.forEach((key) => {
        rejectedKeys.add(key);
        unsentModelKeys.delete(key);
      });
    }
  }
  const excludedKeys = new Set([...releasedKeys, ...rejectedKeys]);

  // 会社不明（other）の新着や新規 LEAK のうち、同じ ID が別会社で既に記録済みのものは通知せず記録だけ残す。
  // LEAK として残ると後から「正式公開」として誤通知されるため、公開済みの印も付ける。
  // 逆に other が先に通知されてから会社が判明した場合は、該当会社のロールへメンションが届くよう通知する
  const otherCandidateKeys = [...new Set([
    ...recorded.newModels
      .flatMap(({ models }) => models)
      .filter((model) => model.vendor === "other" && !excludedKeys.has(model.key))
      .map((model) => model.key),
    ...newLeaks
      .filter((leak) => leak.vendor === "other" && !excludedKeys.has(leak.key))
      .map((leak) => leak.key),
  ])];
  const duplicateOtherKeys = await repo.findOtherKeysKnownByVendor(otherCandidateKeys);
  // PR 題名などの版番号候補（"claude-5.3-fable" 等）が、別表記の正式 ID（"claude-fable-5.3" 等）として
  // 既に同じ会社で DB に記録済みなら二重通知せず、公開済みの印を付ける
  const approximateCandidates = recorded.newModels
    .filter(({ source }) => (
      source.id === INFERENCE_CODE_SOURCE_ID || source.id === INFERENCE_REPOSITORY_SOURCE_ID
    ))
    .flatMap(({ models }) => models)
    .filter((model) => !excludedKeys.has(model.key) && !duplicateOtherKeys.has(model.key))
    .flatMap((model) => {
      const matcher = createCandidateReleaseMatcher(model.modelId);
      return matcher ? [{ model, matcher }] : [];
    });
  const duplicateCandidateKeys = new Set<string>();
  if (approximateCandidates.length > 0) {
    const vendors = [...new Set(approximateCandidates.map(({ model }) => model.vendor))];
    const existingModels = await repo.listRecordedModelsByVendors(vendors);
    for (const { model, matcher } of approximateCandidates) {
      const isAlreadyKnown = existingModels.some((existing) => (
        existing.vendor === model.vendor
        && existing.key !== model.key
        && matcher(existing.modelId)
      ));
      if (isAlreadyKnown) {
        duplicateCandidateKeys.add(model.key);
      }
    }
  }
  const duplicateLeakKeys = [...duplicateOtherKeys, ...duplicateCandidateKeys];
  if (duplicateLeakKeys.length > 0) {
    await repo.markReleased(duplicateLeakKeys);
  }
  const suppressedKeys = new Set([...excludedKeys, ...duplicateLeakKeys]);
  suppressedKeys.forEach((key) => unsentModelKeys.delete(key));

  const groups = [
    ...releaseGroups,
    ...recorded.newModels.flatMap(({ source, models }) => (
      groupNewModels(source, models.filter((model) => !suppressedKeys.has(model.key)))
    )),
  ];
  if (groups.length === 0) {
    return;
  }

  // 通知先のチャンネルを探す。一時的に使えないときは、何も知らせていないまま終える
  const modelCount = groups.reduce((total, group) => total + group.models.length, 0);
  ctx.log.info({ modelCount, groupCount: groups.length }, "model tracker found new models");
  const lookup = setting ? await findNotificationChannel(ctx, setting) : null;
  if (lookup?.status === "unavailable") {
    return;
  }

  // 1通ずつ送り、送れたものから順に、知らせ終えた印を付ける。
  // チャンネルが削除されていたら、送り直しても届かないので、残りは送らずに印だけを付ける
  const discoveredAt = new Date();
  let channel = lookup?.status === "found" ? lookup.channel : null;
  for (const group of groups) {
    if (setting && channel) {
      const result = await sendGroup(ctx, repo, setting, channel, group, discoveredAt);
      if (result === "failed") {
        continue;
      }
      if (result === "channelDeleted") {
        channel = null;
      }
    }

    if (group.kind === "release") {
      await repo.markReleased(group.leakKeys);
    } else {
      group.models.forEach((model) => unsentModelKeys.delete(model.key));
    }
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
