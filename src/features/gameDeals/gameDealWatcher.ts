import type { ButtonInteraction } from "discord.js";
import { MessageFlags } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { componentCardsPayload } from "../../core/componentCard.js";
import { buildSubscriptionButtons, buildSubscriptionDealEmbed } from "./gameDealEmbeds.js";
import { checkSubscriptions, scanCurrentFreeGamesDetailed } from "./gameDealScanner.js";
import { createGameDealRepository } from "./postgresGameDealRepository.js";
import { scanSteamNowFullDiscountItems } from "./steamFreeScanner.js";
import type { GameDealFreeItem, GameDealSubscriptionHit } from "./gameDealTypes.js";
import {
  chunkGameDealItems as chunkItems,
  configuredGameDealChannelId,
  configuredGameDealRoleId,
  fetchGameDealTextChannel as fetchTextChannel,
  gameDealAllowedRoleMentions,
  gameDealRoleMention,
} from "./gameDealDelivery.js";

export type GameDealWatcherDeps = Pick<CoreDeps, "config" | "log" | "client" | "mainPgPool">;

const DEFAULT_TICK_INTERVAL_MS = 60 * 1000;
const DEFAULT_STOP_GRACE_MS = 10_000;

export type GameDealWatcherController = {
  stop(): Promise<void>;
};

type GameDealWatcherControllerOptions = {
  intervalMs: number;
  startDelayMs: number;
  stopGraceMs: number;
  tick(signal: AbortSignal): Promise<void>;
  onTickError?(error: unknown): void;
  setTimeout?(callback: () => void, delay: number): NodeJS.Timeout;
  clearTimeout?(timer: NodeJS.Timeout): void;
  setInterval?(callback: () => void, delay: number): NodeJS.Timeout;
  clearInterval?(timer: NodeJS.Timeout): void;
};

export function createGameDealWatcherController(options: GameDealWatcherControllerOptions): GameDealWatcherController {
  const setDelayed = options.setTimeout ?? setTimeout;
  const clearDelayed = options.clearTimeout ?? clearTimeout;
  const setRepeated = options.setInterval ?? setInterval;
  const clearRepeated = options.clearInterval ?? clearInterval;
  let stopped = false;
  let running = false;
  let activeController: AbortController | null = null;
  let inFlight: Promise<void> | null = null;

  const runTick = () => {
    if (stopped || running) return;
    running = true;
    activeController = new AbortController();
    const currentController = activeController;
    inFlight = Promise.resolve()
      .then(() => options.tick(currentController.signal))
      .catch((error) => options.onTickError?.(error))
      .finally(() => {
        if (activeController === currentController) activeController = null;
        running = false;
        inFlight = null;
      });
  };

  const startupTimer = options.startDelayMs <= 0
    ? undefined
    : setDelayed(runTick, options.startDelayMs);
  if (options.startDelayMs <= 0) queueMicrotask(runTick);
  const intervalTimer = setRepeated(runTick, options.intervalMs);

  return {
    async stop(): Promise<void> {
      if (stopped) {
        if (inFlight) await inFlight;
        return;
      }
      stopped = true;
      if (startupTimer) clearDelayed(startupTimer);
      clearRepeated(intervalTimer);
      const current = inFlight;
      if (!current) return;
      let graceExpired = false;
      let graceTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        current,
        new Promise<void>((resolve) => {
          graceTimer = setDelayed(() => {
            graceExpired = true;
            activeController?.abort();
            resolve();
          }, options.stopGraceMs);
        }),
      ]);
      if (graceTimer) clearDelayed(graceTimer);
      if (graceExpired) await current;
    },
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Game deal watcher stopped", "AbortError");
}

type SubscriptionNotifyGroup = {
  hit: GameDealSubscriptionHit;
  userIds: Set<string>;
  subscriptionIds: string[];
};

type SubscriptionSeenRepository = {
  updateSubscriptionsSeen(hits: GameDealSubscriptionHit[]): Promise<GameDealSubscriptionHit[]>;
};

type FreeNotificationRepository = Pick<
  ReturnType<typeof createGameDealRepository>,
  "listEnabledNotifyChannels" | "upsertFreeSeen" | "markFreeNotified" | "markSteamFreeEventsNotified"
>;

type SubscriptionNotificationRepository = SubscriptionSeenRepository & Pick<
  ReturnType<typeof createGameDealRepository>,
  "createTargetNotification" | "setNotificationMessage" | "markSubscriptionsNotified"
>;

function subscriptionNotifyKey(hit: GameDealSubscriptionHit): string {
  return [
    hit.subscription.guildId,
    hit.subscription.channelId,
    hit.subscription.platform,
    hit.subscription.targetId,
    hit.stateKey,
  ].join(":");
}

export async function groupSubscriptionNotificationHits(
  hits: GameDealSubscriptionHit[],
  repo: SubscriptionSeenRepository,
  signal?: AbortSignal,
): Promise<{ detectedCount: number; groups: Map<string, SubscriptionNotifyGroup> }> {
  throwIfAborted(signal);
  const notifyHits = await repo.updateSubscriptionsSeen(hits);
  const groups = new Map<string, SubscriptionNotifyGroup>();
  for (const hit of notifyHits) {
    const key = subscriptionNotifyKey(hit);
    const group = groups.get(key);
    if (group) {
      group.userIds.add(hit.subscription.userId);
      group.subscriptionIds.push(hit.subscription.id);
    } else {
      groups.set(key, {
        hit,
        userIds: new Set([hit.subscription.userId]),
        subscriptionIds: [hit.subscription.id],
      });
    }
  }
  return { detectedCount: hits.length, groups };
}

// 無料配布の通知: 送信できた配布を、保存先（Steam とそれ以外）ごとにまとめて通知済みにする。
async function markItemsNotified(
  repo: FreeNotificationRepository,
  items: GameDealFreeItem[],
): Promise<void> {
  const steamItems = items.filter((item) => item.platform === "steam");
  const otherItems = items.filter((item) => item.platform !== "steam");
  await repo.markSteamFreeEventsNotified(steamItems.map((item) => item.dedupeKey));
  await repo.markFreeNotified(otherItems.map((item) => item.dedupeKey));
}

export async function notifyFreeGameDealItems(
  ctx: Pick<GameDealWatcherDeps, "config" | "log" | "client">,
  repo: FreeNotificationRepository,
  freeItems: GameDealFreeItem[],
  signal?: AbortSignal,
): Promise<number> {
  const configuredChannelId = configuredGameDealChannelId(ctx);
  if (freeItems.length === 0) return 0;
  if (!configuredChannelId) {
    ctx.log.warn(
      { botProfile: ctx.config.BOT_PROFILE, itemCount: freeItems.length },
      "game deal free notification skipped because profile GAME_DEAL_CHANNEL_ID is not configured",
    );
    return 0;
  }
  const channels = await repo.listEnabledNotifyChannels();
  if (channels.length === 0) {
    ctx.log.warn({ itemCount: freeItems.length }, "game deal free notification skipped because no guild has enabled notify channel");
    return 0;
  }
  const notifyItems: GameDealFreeItem[] = [];
  for (const item of freeItems) {
    throwIfAborted(signal);
    if (item.platform === "steam") {
      notifyItems.push(item);
      continue;
    }
    if ((await repo.upsertFreeSeen(item)).shouldNotify) {
      notifyItems.push(item);
    }
  }
  if (notifyItems.length === 0) return 0;
  let sentCount = 0;
  const channel = await fetchTextChannel(ctx.client, configuredChannelId);
  if (!channel) {
    ctx.log.warn({ channelId: configuredChannelId }, "game deal notify channel unavailable");
    return 0;
  }
  // 送信に成功したら、中断の確認より先に通知済みを記録する。記録の前に止まると、再起動後に同じ通知が二重に届く。
  for (const chunk of chunkItems(notifyItems)) {
    throwIfAborted(signal);
    if (chunk.some((item) => item.components && item.components.length > 0)) {
      for (const item of chunk) {
        throwIfAborted(signal);
        const sent = await channel
          .send({
            ...componentCardsPayload([item.embed], item.components ?? []),
            allowedMentions: { parse: [] },
          })
          .catch((err) => {
            ctx.log.warn({ err }, "game deal free notification send failed");
            return null;
        });
        if (sent) {
          sentCount += 1;
          await markItemsNotified(repo, [item]);
        }
      }
    } else {
      const sent = await channel
        .send({
          ...componentCardsPayload(chunk.map((item) => item.embed)),
          allowedMentions: { parse: [] },
        })
        .catch((err) => {
          ctx.log.warn({ err }, "game deal free notification send failed");
          return null;
        });
      if (sent) {
        sentCount += chunk.length;
        await markItemsNotified(repo, chunk);
      }
    }
  }
  throwIfAborted(signal);
  // メンションを先に送ると、カード送信が失敗し続ける間、巡回のたびにメンションだけが届く。
  // 全チャンクの処理後に1件以上カードを送れていれば、ロールメンションを1回だけ送る。
  if (sentCount > 0) {
    const roleMention = gameDealRoleMention(ctx);
    if (roleMention) {
      await channel
        .send({ content: roleMention, allowedMentions: gameDealAllowedRoleMentions(ctx) })
        .catch((err) => ctx.log.warn({ err }, "game deal free role mention send failed"));
    }
  }
  return sentCount;
}

export async function notifySubscriptionHits(
  ctx: Pick<GameDealWatcherDeps, "config" | "log" | "client">,
  repo: SubscriptionNotificationRepository,
  hits: GameDealSubscriptionHit[],
  signal?: AbortSignal,
): Promise<number> {
  const configuredChannelId = configuredGameDealChannelId(ctx);
  const grouped = await groupSubscriptionNotificationHits(hits, repo, signal);

  for (const group of grouped.groups.values()) {
    throwIfAborted(signal);
    const { hit } = group;
    if (!configuredChannelId) {
      ctx.log.warn(
        { botProfile: ctx.config.BOT_PROFILE, subscriptionIds: group.subscriptionIds },
        "game deal subscription notification skipped because profile GAME_DEAL_CHANNEL_ID is not configured",
      );
      continue;
    }
    const channel = await fetchTextChannel(ctx.client, configuredChannelId);
    if (!channel) continue;
    const users = [...group.userIds];
    const notificationId = await repo.createTargetNotification({
      guildId: hit.subscription.guildId,
      platform: hit.subscription.platform,
      targetId: hit.subscription.targetId,
      subscriptionId: group.subscriptionIds[0]!,
      userId: users[0]!,
    });
    const sent = await channel
      .send({
        ...componentCardsPayload([buildSubscriptionDealEmbed(hit)], [buildSubscriptionButtons(notificationId)]),
        allowedMentions: { parse: [] },
      })
      .catch((err) => {
        ctx.log.warn({ err, subscriptionIds: group.subscriptionIds }, "game deal subscription notification send failed");
        return null;
      });
    if (sent) {
      await repo.markSubscriptionsNotified(group.subscriptionIds, hit.stateKey);
      // メンションを先に送ると、カード送信が失敗し続ける間、巡回のたびにメンションだけが届く。
      // カードを送れたときだけメンションを送り、メンションの失敗は警告だけで記録は取り消さない。
      await channel
        .send({
          content: `${users.map((userId) => `<@${userId}>`).join(" ")} 登録したゲームが割引されています。`,
          allowedMentions: { users },
        })
        .catch((err) => {
          ctx.log.warn({ err, subscriptionIds: group.subscriptionIds }, "game deal subscription mention send failed");
        });
      await repo.setNotificationMessage(notificationId, sent.id);
    }
  }
  return grouped.detectedCount;
}

async function scanAndNotifySubscriptions(ctx: GameDealWatcherDeps, signal?: AbortSignal): Promise<number> {
  const repo = createGameDealRepository(ctx);
  const subscriptions = await repo.listActiveSubscriptions();
  const hits = await checkSubscriptions(ctx, subscriptions, { signal }).catch((err) => {
    if (signal?.aborted) throw err;
    ctx.log.warn({ err }, "game deal subscription check failed");
    return [] as GameDealSubscriptionHit[];
  });
  return notifySubscriptionHits(ctx, repo, hits, signal);
}

export function startGameDealWatcher(ctx: GameDealWatcherDeps, intervalMs = DEFAULT_TICK_INTERVAL_MS): GameDealWatcherController {
  let lastSteamNowAt = 0;
  let lastEpicAt = 0;
  let lastSubscriptionAt = 0;
  const tick = async (signal: AbortSignal) => {
    throwIfAborted(signal);

    // どの確認も時刻になっていない回は、状態の保存もログ出力もしない。
    const now = Date.now();
    const isSteamNowDue = now - lastSteamNowAt >= ctx.config.GAME_DEAL_STEAM_NOW_INTERVAL_MS;
    const isEpicDue = now - lastEpicAt >= ctx.config.GAME_DEAL_EPIC_INTERVAL_MS;
    const isSubscriptionDue =
      now - lastSubscriptionAt >= ctx.config.GAME_DEAL_SUBSCRIPTION_INTERVAL_MS;
    if (!isSteamNowDue && !isEpicDue && !isSubscriptionDue) {
      return;
    }

    const repo = createGameDealRepository(ctx);
    await repo.markScanStarted();
    let detectedCount = 0;
    let notifiedCount = 0;
    try {
      throwIfAborted(signal);
      if (isSteamNowDue) {
        lastSteamNowAt = now;
        const steamNowItems = await scanSteamNowFullDiscountItems(ctx, undefined, { onlyUnnotified: true, signal }).catch((err) => {
          if (!signal.aborted) ctx.log.warn({ err }, "steam now full discount scheduled scan failed");
          return [];
        });
        detectedCount += steamNowItems.length;
        notifiedCount += await notifyFreeGameDealItems(ctx, repo, steamNowItems, signal);
      }
      throwIfAborted(signal);
      if (isEpicDue) {
        lastEpicAt = now;
        const scan = await scanCurrentFreeGamesDetailed(ctx, { signal }).catch((err) => {
          if (!signal.aborted) ctx.log.warn({ err }, "epic scheduled scan failed");
          return { items: [], sources: [] };
        });
        const epicItems = scan.items.filter((item) => item.platform === "epic");
        detectedCount += epicItems.length;
        notifiedCount += await notifyFreeGameDealItems(ctx, repo, epicItems, signal);
      }
      throwIfAborted(signal);
      if (isSubscriptionDue) {
        lastSubscriptionAt = now;
        detectedCount += await scanAndNotifySubscriptions(ctx, signal);
      }
      throwIfAborted(signal);
      const successAt = new Date().toISOString();
      await repo.markScanSuccess(detectedCount, successAt);
      ctx.log.info({ detectedCount, notifiedCount }, "game deal watcher tick completed");
    } catch (err) {
      if (signal.aborted) {
        ctx.log.info("game deal watcher stopped");
        return;
      }
      await repo.markScanError(err instanceof Error ? err.message : String(err));
      ctx.log.warn({ err }, "game deal watcher tick failed");
    }
  };
  ctx.log.debug(
    {
      intervalMs,
      botProfile: ctx.config.BOT_PROFILE,
      gameDealChannelId: configuredGameDealChannelId(ctx),
      gameDealNotifyRoleId: configuredGameDealRoleId(ctx),
    },
    "game deal watcher started",
  );
  return createGameDealWatcherController({
    intervalMs,
    startDelayMs: 8_000,
    stopGraceMs: DEFAULT_STOP_GRACE_MS,
    tick,
    onTickError: (err) => ctx.log.warn({ err }, "game deal watcher tick failed"),
  });
}

export async function handleGameDealButton(interaction: ButtonInteraction, ctx: Pick<CoreDeps, "mainPgPool">): Promise<boolean> {
  const [domain, action, notificationId] = interaction.customId.split(":");
  if (domain !== "gameDeals" || !action || !notificationId) return false;
  const repo = createGameDealRepository(ctx);
  const row = await repo.getNotification(notificationId);
  if (!row) {
    await interaction.reply({ content: "この通知は処理できません。", flags: MessageFlags.Ephemeral });
    return true;
  }
  if (action === "purchase" && row.guildId && row.targetPlatform && row.targetId) {
    const changes = await repo.deactivateSubscriptionForTargetUser({
      guildId: row.guildId,
      userId: interaction.user.id,
      platform: row.targetPlatform,
      targetId: row.targetId,
    });
    await interaction.reply({
      content: changes > 0 ? "購入済みとして、このゲームの今後の通知を停止しました。" : "このゲームはあなたの監視リストにありません。",
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }
  if (interaction.user.id !== row.userId) {
    await interaction.reply({ content: "このボタンは登録したユーザーのみ使用できます。", flags: MessageFlags.Ephemeral });
    return true;
  }
  if (row.actionPressed) {
    await interaction.reply({ content: "この通知は既に処理済みです。", flags: MessageFlags.Ephemeral });
    return true;
  }
  await repo.markNotificationPressed(notificationId, action);
  if (action === "stop") {
    await repo.deactivateSubscription(row.subscriptionId);
  }
  await interaction.update({ components: [] });
  return true;
}
