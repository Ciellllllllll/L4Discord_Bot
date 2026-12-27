import type { CoreDeps } from "../../core/deps.js";
import {
  createCandidateReleaseMatcher,
  INFERENCE_CODE_SOURCE_ID,
} from "./inferenceCodeSource.js";
import { INFERENCE_REPOSITORY_SOURCE_ID } from "./inferenceRepositorySource.js";
import { groupNewModels, type NewModelGroup } from "./modelTrackerCards.js";
import {
  filterModelsWithDecisionsApi,
  type RejectedCandidateCache,
} from "./modelTrackerDecisionFilter.js";
import { findNotificationChannel, sendGroup } from "./modelTrackerNotifier.js";
import type {
  ModelTrackerSetting,
  PostgresModelTrackerRepository,
} from "./modelTrackerRepository.js";
import {
  findReleasedLeaks,
  type OpenLeak,
  type ReleaseSourceResult,
} from "./modelTrackerReleases.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";

export type ModelTrackerNotificationDeps = Pick<CoreDeps, "config" | "log" | "client">;

// 1つの情報源から、今回の確認で得たモデル。
export type SourceModels = {
  source: ModelTrackerSource;
  models: TrackedModel[];
};

// 取得結果を記録して、用途ごとに分けたもの。
export type RecordedModels = {
  // どの情報源でもまだ見ていなかったモデル
  newModels: SourceModels[];
  // 公開済みの一覧（LEAK の照合に使う）。今公開されたとは言えないもの（いつ公開されたか分からない
  // 初めて取得した一覧と、以前から公開されていたモデル）は、知らせないように baselineReleases へ分ける
  releases: ReleaseSourceResult[];
  baselineReleases: ReleaseSourceResult[];
  // 今回の確認で、構造化ソース（decisionContext なし）からも確認されたモデルのキー
  structuredModelKeys: Set<string>;
};

// まだ正式公開を知らせていない LEAK を、以前からあったものと、今回初めて記録したものに分けたもの。
export type OpenLeaks = {
  previousLeaks: OpenLeak[];
  newLeaks: OpenLeak[];
};

export type NotifyRecordedModelsParams = {
  ctx: ModelTrackerNotificationDeps;
  repo: PostgresModelTrackerRepository;
  signal: AbortSignal;
  setting: ModelTrackerSetting | null;
  recorded: RecordedModels;
  openLeaks: OpenLeaks;
  unsentModelKeys: Set<string>;
  rejectedCache: RejectedCandidateCache;
};

type ResolveReleasedLeaksParams = {
  repo: PostgresModelTrackerRepository;
  recorded: RecordedModels;
  openLeaks: OpenLeaks;
  unsentModelKeys: Set<string>;
};

type ReleasedLeaksResult = {
  releaseGroups: NewModelGroup[];
  releasedKeys: Set<string>;
};

type ReviewDecisionCandidatesParams = {
  ctx: Pick<CoreDeps, "config" | "log">;
  repo: PostgresModelTrackerRepository;
  signal: AbortSignal;
  recorded: RecordedModels;
  releasedKeys: ReadonlySet<string>;
  unsentModelKeys: Set<string>;
  rejectedCache: RejectedCandidateCache;
};

type MarkDuplicateModelsParams = {
  repo: PostgresModelTrackerRepository;
  recorded: RecordedModels;
  newLeaks: readonly OpenLeak[];
  excludedKeys: ReadonlySet<string>;
  unsentModelKeys: Set<string>;
};

type SendNotificationGroupsParams = {
  ctx: Pick<CoreDeps, "log" | "client">;
  repo: PostgresModelTrackerRepository;
  setting: ModelTrackerSetting | null;
  groups: readonly NewModelGroup[];
  unsentModelKeys: Set<string>;
};

/**
 * 公開済み LEAK を判定し、通知不要なモデルに公開済みの印を付ける。
 * 印を付けた直後に unsentModelKeys から外し、後続の中断で DB から消されないようにする。
 */
async function resolveReleasedLeaks({
  repo,
  recorded,
  openLeaks: { previousLeaks, newLeaks },
  unsentModelKeys,
}: ResolveReleasedLeaksParams): Promise<ReleasedLeaksResult> {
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
  return { releaseGroups, releasedKeys };
}

/**
 * テキスト抽出系の新着候補を Gemini Decisions API で審査し、誤検知を DB から消す。
 * 審査中に中断されたときは null を返し、未処理モデルのロールバックを呼び出し元へ委ねる。
 */
async function reviewDecisionCandidates({
  ctx,
  repo,
  signal,
  recorded,
  releasedKeys,
  unsentModelKeys,
  rejectedCache,
}: ReviewDecisionCandidatesParams): Promise<Set<string> | null> {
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
  if (decisionCandidates.length === 0) {
    return rejectedKeys;
  }

  // 候補を審査し、中断されていなければ誤検知だけを DB と未通知一覧から除く
  const decidedRejected = await filterModelsWithDecisionsApi(
    ctx,
    signal,
    decisionCandidates,
    rejectedCache,
  );
  if (signal.aborted) {
    return null;
  }
  if (decidedRejected.size > 0) {
    await repo.forgetModels([...decidedRejected]);
    decidedRejected.forEach((key) => {
      rejectedKeys.add(key);
      unsentModelKeys.delete(key);
    });
  }
  return rejectedKeys;
}

/**
 * 既存モデルと重複する新着・新規 LEAK を判定して公開済みの印を付け、通知対象から除く。
 * 印付けが終わった直後に、除外済み・重複済みのキーを unsentModelKeys から外す。
 */
async function markDuplicateModels({
  repo,
  recorded,
  newLeaks,
  excludedKeys,
  unsentModelKeys,
}: MarkDuplicateModelsParams): Promise<Set<string>> {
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

  // 重複と確定したモデルに印を付け、通知対象から除いたキーを未通知一覧から外す
  const duplicateLeakKeys = [...duplicateOtherKeys, ...duplicateCandidateKeys];
  if (duplicateLeakKeys.length > 0) {
    await repo.markReleased(duplicateLeakKeys);
  }
  const suppressedKeys = new Set([...excludedKeys, ...duplicateLeakKeys]);
  suppressedKeys.forEach((key) => unsentModelKeys.delete(key));
  return suppressedKeys;
}

/**
 * 通知先チャンネルを取得し、グループごとに1通ずつ送信して知らせ終えた印を付ける。
 * 送信に成功したグループから順に unsentModelKeys から外す。
 */
async function sendNotificationGroups({
  ctx,
  repo,
  setting,
  groups,
  unsentModelKeys,
}: SendNotificationGroupsParams): Promise<void> {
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

/**
 * 記録した結果から、新着と正式公開を通知する。知らせ終えたモデルは unsentModelKeys から除く。
 * setting が無い（通知先が未設定の）ときは、送らずに、知らせ終えたものとして扱う。
 */
export async function notifyRecordedModels({
  ctx,
  repo,
  signal,
  setting,
  recorded,
  openLeaks,
  unsentModelKeys,
  rejectedCache,
}: NotifyRecordedModelsParams): Promise<void> {
  // 公開済み LEAK の判定と印付けを行う
  const { releaseGroups, releasedKeys } = await resolveReleasedLeaks({
    repo,
    recorded,
    openLeaks,
    unsentModelKeys,
  });

  // テキスト抽出系の新着候補を AI 審査し、中断時は後続へ進まず終える
  const rejectedKeys = await reviewDecisionCandidates({
    ctx,
    repo,
    signal,
    recorded,
    releasedKeys,
    unsentModelKeys,
    rejectedCache,
  });
  if (rejectedKeys === null) {
    return;
  }

  // 既存モデルと重複する候補に印を付け、通知対象から除く
  const excludedKeys = new Set([...releasedKeys, ...rejectedKeys]);
  const suppressedKeys = await markDuplicateModels({
    repo,
    recorded,
    newLeaks: openLeaks.newLeaks,
    excludedKeys,
    unsentModelKeys,
  });

  // 残った新着と正式公開をまとめ、通知先を取得して順に送信する
  const groups = [
    ...releaseGroups,
    ...recorded.newModels.flatMap(({ source, models }) => (
      groupNewModels(source, models.filter((model) => !suppressedKeys.has(model.key)))
    )),
  ];
  await sendNotificationGroups({ ctx, repo, setting, groups, unsentModelKeys });
}
