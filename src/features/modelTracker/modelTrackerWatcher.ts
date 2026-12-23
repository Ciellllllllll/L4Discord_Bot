import type { SendableChannels } from "discord.js";
import { componentCardsPayload } from "../../core/componentCard.js";
import type { CoreDeps } from "../../core/deps.js";
import { buildNewModelsCard, groupNewModels, type NewModelGroup } from "./modelTrackerCards.js";
import { PostgresModelTrackerRepository, type ModelTrackerSetting } from "./modelTrackerRepository.js";
import { createModelTrackerSources } from "./modelTrackerSources.js";
import type { ModelTrackerSource } from "./modelTrackerTypes.js";
import { roleVendorId, vendorLabel } from "./modelTrackerVendors.js";

export type ModelTrackerWatcherDeps = Pick<CoreDeps, "config" | "log" | "client" | "mainPgPool">;

export type ModelTrackerWatcherController = {
  stop(): Promise<void>;
};

const SCAN_INTERVAL_MS = 10 * 60 * 1000;
// 起動直後は他の初期化処理が重なるため、少し待ってから最初の確認をする。
const START_DELAY_MS = 30 * 1000;

/**
 * すべての情報源を確認し、どの情報源でもまだ見ていなかったモデルを通知する。
 * 情報源の順に記録するので、同じモデルが同時に複数の情報源に出ても、通知は1回だけになる。
 */
export async function scanModelTracker(
  ctx: ModelTrackerWatcherDeps,
  signal: AbortSignal,
  sources: readonly ModelTrackerSource[],
): Promise<void> {
  // すべての情報源を同時に取得する。1つが失敗しても、他の情報源の結果は使う
  const results = await Promise.allSettled(sources.map((source) => source.fetchModels(signal)));
  if (signal.aborted) {
    return;
  }

  // 情報源ごとに記録し、新しいモデルを集める。取得に失敗した情報源は、モデルが消えたとは扱わず飛ばす
  const repo = new PostgresModelTrackerRepository(ctx.mainPgPool);
  const groups: NewModelGroup[] = [];
  for (let i = 0; i < sources.length; i += 1) {
    const source = sources[i]!;
    const result = results[i]!;
    if (result.status === "rejected") {
      ctx.log.warn({ err: result.reason, sourceId: source.id }, "model tracker source fetch failed");
      continue;
    }
    const newModels = await repo.recordSourceModels(source.id, result.value);
    groups.push(...groupNewModels(source.label, newModels));
  }
  if (groups.length === 0) {
    return;
  }

  // 通知先を設定しているサーバーへ送る
  const modelCount = groups.reduce((total, group) => total + group.models.length, 0);
  ctx.log.info({ modelCount, groupCount: groups.length }, "model tracker found new models");
  const discoveredAt = new Date();
  for (const setting of await repo.listSettings()) {
    await notifyNewModels(ctx, setting, groups, discoveredAt);
  }
}

async function fetchSendableChannel(ctx: Pick<CoreDeps, "client">, channelId: string): Promise<SendableChannels | null> {
  const channel = await ctx.client.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isTextBased() || channel.isDMBased() || !channel.isSendable()) {
    return null;
  }
  return channel;
}

/** 会社ごとに、ロールのメンション（設定があれば）と通知カードを送る。 */
async function notifyNewModels(
  ctx: ModelTrackerWatcherDeps,
  setting: ModelTrackerSetting,
  groups: readonly NewModelGroup[],
  discoveredAt: Date,
): Promise<void> {
  const channel = await fetchSendableChannel(ctx, setting.channelId);
  if (!channel) {
    ctx.log.warn({ guildId: setting.guildId, channelId: setting.channelId }, "model tracker channel unavailable");
    return;
  }

  for (const group of groups) {
    // カード（Components V2）には本文を付けられないため、メンションは別のメッセージで送る
    const roleId = setting.vendorRoles.get(roleVendorId(group.vendor));
    if (roleId) {
      await channel
        .send({
          content: `<@&${roleId}> ${vendorLabel(group.vendor)} の新しいモデルが見つかりました。`,
          allowedMentions: { roles: [roleId] },
        })
        .catch((err) => ctx.log.warn({ err, guildId: setting.guildId }, "model tracker role mention send failed"));
    }
    await channel
      .send({
        ...componentCardsPayload([buildNewModelsCard(group, discoveredAt)]),
        allowedMentions: { parse: [] },
      })
      .catch((err) => ctx.log.warn({ err, guildId: setting.guildId }, "model tracker notification send failed"));
  }
}

/** 定期確認を始める。stop() は、実行中の確認を中断して終わるのを待つ。 */
export function startModelTrackerWatcher(ctx: ModelTrackerWatcherDeps): ModelTrackerWatcherController {
  const abortController = new AbortController();
  const sources = createModelTrackerSources(ctx.config);
  let inFlight: Promise<void> | null = null;

  // 前回の確認が終わっていなければ、今回は飛ばす（同じモデルを二重に処理しないため）
  const run = () => {
    if (inFlight || abortController.signal.aborted) {
      return;
    }
    inFlight = scanModelTracker(ctx, abortController.signal, sources)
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
