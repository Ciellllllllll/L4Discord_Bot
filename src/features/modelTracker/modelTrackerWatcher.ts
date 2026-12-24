import type { SendableChannels } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { isDiscordUnknownChannelOrNotFound } from "../../core/discordErrors.js";
import {
  buildNewModelsMessage,
  groupNewModels,
  type NewModelGroup,
} from "./modelTrackerCards.js";
import {
  PostgresModelTrackerRepository,
  type ModelTrackerSetting,
} from "./modelTrackerRepository.js";
import { findReleasedLeaks, type ReleaseSourceResult } from "./modelTrackerReleases.js";
import { createModelTrackerSources } from "./modelTrackerSources.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { roleVendorId } from "./modelTrackerVendors.js";

export type ModelTrackerWatcherDeps = Pick<CoreDeps, "config" | "log" | "client" | "mainPgPool">;

export type ModelTrackerWatcherController = {
  stop(): Promise<void>;
};

// 公式の発表より早く気付けるよう、1分ごとに確認する。
const SCAN_INTERVAL_MS = 60 * 1000;
// 間隔を長くする情報源（isInfrequent）は、10回に1回（10分ごと）だけ確認する。
const INFREQUENT_SCAN_EVERY = 10;
// 全情報源がそろってから通知するため、1つの遅れで通知が止まらないよう、待つ時間を区切る。
const SOURCE_TIMEOUT_MS = 20 * 1000;
// 起動直後は他の初期化処理が重なるため、少し待ってから最初の確認をする。
const START_DELAY_MS = 30 * 1000;

/** 今回の確認で使う情報源を選ぶ。scanIndex は、起動してから何回目の確認か（0始まり）。 */
export function selectSourcesForScan(
  sources: readonly ModelTrackerSource[],
  scanIndex: number,
): ModelTrackerSource[] {
  return sources.filter((source) => !source.isInfrequent || scanIndex % INFREQUENT_SCAN_EVERY === 0);
}

/**
 * 渡された情報源を確認し、どの情報源でもまだ見ていなかったモデルを通知する。
 * 情報源の順に記録するので、同じモデルが同時に複数の情報源に出ても、通知は1回だけになる。
 */
export async function scanModelTracker(
  ctx: ModelTrackerWatcherDeps,
  signal: AbortSignal,
  sources: readonly ModelTrackerSource[],
): Promise<void> {
  // すべての情報源を同時に取得する。1つが失敗しても、他の情報源の結果は使う
  const fetchSignal = AbortSignal.any([signal, AbortSignal.timeout(SOURCE_TIMEOUT_MS)]);
  const results = await Promise.allSettled(
    sources.map((source) => source.fetchModels(fetchSignal)),
  );
  if (signal.aborted) {
    return;
  }

  // 情報源ごとに記録し、新しいモデルを集める。取得に失敗した情報源は、モデルが消えたとは扱わず飛ばす
  const repo = new PostgresModelTrackerRepository(ctx.mainPgPool);
  const newModelResults: { source: ModelTrackerSource; models: TrackedModel[] }[] = [];
  const releaseResults: ReleaseSourceResult[] = [];
  const baselineResults: ReleaseSourceResult[] = [];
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
    if (source.stage === "release") {
      const isBaselineDone = await repo.hasBaseline(source.id);
      (isBaselineDone ? releaseResults : baselineResults).push({ source, models: result.value });
    }
    const newModels = await repo.recordSourceModels(source.id, result.value);
    newModelResults.push({ source, models: newModels });
  }

  // LEAK で見つけたモデルが公開済みの一覧に載ったら、新着ではなく「正式公開」として知らせる。
  // 初めて取得した一覧に載っていたものは、いつ公開されたか分からないので、知らせずに印だけ付ける
  const leakSourceIds = sources.filter(({ stage }) => stage === "leak").map(({ id }) => id);
  const openLeaks = await repo.listOpenLeaks(leakSourceIds);
  const alreadyReleased = findReleasedLeaks(openLeaks, baselineResults);
  await repo.markReleased(alreadyReleased.flatMap(({ leakKeys }) => leakKeys));
  const releaseGroups = findReleasedLeaks(openLeaks, releaseResults);
  const releasedKeys = new Set(
    releaseGroups.flatMap(({ models }) => models.map((model) => model.key)),
  );
  const groups = [
    ...releaseGroups,
    ...newModelResults.flatMap(({ source, models }) => (
      groupNewModels(source, models.filter((model) => !releasedKeys.has(model.key)))
    )),
  ];
  if (groups.length === 0) {
    return;
  }

  // 通知先を設定しているサーバーへ送る
  const modelCount = groups.reduce((total, group) => total + group.models.length, 0);
  ctx.log.info({ modelCount, groupCount: groups.length }, "model tracker found new models");
  const discoveredAt = new Date();
  const failedGroups = new Set<NewModelGroup>();
  for (const setting of await repo.listSettings()) {
    for (const group of await notifyNewModels(ctx, repo, setting, groups, discoveredAt)) {
      failedGroups.add(group);
    }
  }

  // 送れた正式公開には印を付ける。送れなかったものは印が無いままなので、次の確認で送り直される
  const sentReleases = releaseGroups.filter((group) => !failedGroups.has(group));
  await repo.markReleased(sentReleases.flatMap(({ leakKeys }) => leakKeys));

  // 送れなかった新着モデルは記録を消し、次の確認で送り直す。
  // 通知先が複数のサーバーにあると、送れたサーバーにも、もう一度届く
  if (failedGroups.size > 0) {
    const failedKeys = [...failedGroups]
      .filter(({ kind }) => kind !== "release")
      .flatMap(({ models }) => models.map((model) => model.key));
    await repo.forgetModels(failedKeys);
    ctx.log.warn({ groupCount: failedGroups.size }, "model tracker notification will be retried");
  }
}

// 通知先チャンネルを探した結果。deleted は送り直しても届かないので、通知をあきらめる。
type ChannelLookup =
  | { status: "found"; channel: SendableChannels }
  | { status: "deleted" }
  | { status: "unavailable"; error?: unknown };

async function fetchSendableChannel(
  ctx: Pick<CoreDeps, "client">,
  channelId: string,
): Promise<ChannelLookup> {
  let channel;
  try {
    channel = await ctx.client.channels.fetch(channelId);
  } catch (error) {
    // 権限不足や通信エラーは直る見込みがあるため、削除だけを見分ける
    if (isDiscordUnknownChannelOrNotFound(error)) {
      return { status: "deleted" };
    }
    return { status: "unavailable", error };
  }
  if (!channel || !channel.isTextBased() || channel.isDMBased() || !channel.isSendable()) {
    return { status: "unavailable" };
  }
  return { status: "found", channel };
}

/**
 * 会社ごとに、通知カード（設定があればロールのメンション付き）を1通ずつ送る。
 * 正式公開は、もとの LEAK の投稿への返信にする（投稿が残っていなければ、普通に送る）。
 * 送れなかった、送り直すべきグループを返す。
 * 通知先チャンネルが削除されていたときは、送り直さない（空を返す）。
 */
async function notifyNewModels(
  ctx: ModelTrackerWatcherDeps,
  repo: PostgresModelTrackerRepository,
  setting: ModelTrackerSetting,
  groups: readonly NewModelGroup[],
  discoveredAt: Date,
): Promise<NewModelGroup[]> {
  const logBindings = { guildId: setting.guildId, channelId: setting.channelId };
  const lookup = await fetchSendableChannel(ctx, setting.channelId);
  if (lookup.status === "deleted") {
    ctx.log.warn(logBindings, "model tracker channel was deleted; notification skipped");
    return [];
  }
  if (lookup.status === "unavailable") {
    ctx.log.warn({ ...logBindings, err: lookup.error }, "model tracker channel unavailable");
    return [...groups];
  }

  const failedGroups: NewModelGroup[] = [];
  for (const group of groups) {
    // ロールのメンションは、カードと同じメッセージに入れる（片方だけ届くことが無いように）
    const roleId = setting.vendorRoles.get(roleVendorId(group.vendor)) ?? null;
    const message = buildNewModelsMessage(group, discoveredAt, roleId);
    const leakMessageId = group.kind === "release"
      ? await repo.findLeakMessageId(setting, group.leakKeys)
      : null;
    const reply = leakMessageId
      ? { messageReference: leakMessageId, failIfNotExists: false }
      : undefined;

    let sentMessage;
    try {
      sentMessage = await lookup.channel.send({ ...message, reply });
    } catch (sendError) {
      // 送信の途中でチャンネルが削除されたときも、残りを含めて送り直さない
      if (isDiscordUnknownChannelOrNotFound(sendError)) {
        ctx.log.warn(logBindings, "model tracker channel was deleted; notification skipped");
        return failedGroups;
      }
      ctx.log.warn({ ...logBindings, err: sendError }, "model tracker notification send failed");
      failedGroups.push(group);
      continue;
    }

    // 後で正式公開を返信できるように、LEAK の投稿を覚える
    if (group.kind === "leak") {
      const modelKeys = group.models.map((model) => model.key);
      await repo.saveLeakMessage(setting, sentMessage.id, modelKeys);
    }
  }
  return failedGroups;
}

/** 定期確認を始める。stop() は、実行中の確認を中断して終わるのを待つ。 */
export function startModelTrackerWatcher(
  ctx: ModelTrackerWatcherDeps,
): ModelTrackerWatcherController {
  const abortController = new AbortController();
  const sources = createModelTrackerSources(ctx.config);
  let inFlight: Promise<void> | null = null;
  let scanIndex = 0;

  // 前回の確認が終わっていなければ、今回は飛ばす（同じモデルを二重に処理しないため）
  const run = () => {
    if (inFlight || abortController.signal.aborted) {
      return;
    }
    const scanSources = selectSourcesForScan(sources, scanIndex);
    scanIndex += 1;
    inFlight = scanModelTracker(ctx, abortController.signal, scanSources)
      .catch((err) => {
        if (!abortController.signal.aborted) {
          ctx.log.warn({ err }, "model tracker scan failed");
        }
      })
      .finally(() => {
        inFlight = null;
      });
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
      abortController.abort();
      await inFlight;
    },
  };
}
