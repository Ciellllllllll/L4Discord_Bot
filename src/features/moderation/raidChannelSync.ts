import type {
  Guild,
  GuildBasedChannel,
  NonThreadGuildBasedChannel,
} from "discord.js";
import type pino from "pino";
import {
  buildChannelLockPlan,
  computeRestoredOverwrites,
  type RaidChannelSnapshot,
  type RaidOverwriteState,
} from "./raidPermissions.js";

const RAID_ACTIVATE_REASON = "Raidモード発動によるロック";
const RAID_DEACTIVATE_REASON = "Raidモード終了による復元";

export type RaidChannelFailure = {
  id: string;
  name: string;
  error: string;
};

export type ChannelLockPlanEntry = {
  channel: NonThreadGuildBasedChannel;
  nextOverwrites: RaidOverwriteState[];
  changed: boolean;
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isLockableGuildChannel(channel: GuildBasedChannel | null): channel is NonThreadGuildBasedChannel {
  return channel !== null && !channel.isThread() && "permissionOverwrites" in channel;
}

function readChannelOverwrites(channel: NonThreadGuildBasedChannel): RaidOverwriteState[] {
  const result: RaidOverwriteState[] = [];
  for (const overwrite of channel.permissionOverwrites.cache.values()) {
    result.push({
      id: overwrite.id,
      type: overwrite.type,
      allow: overwrite.allow.bitfield,
      deny: overwrite.deny.bitfield,
    });
  }
  return result;
}

// スレッドを除く全チャンネルから、ロック前のスナップショットと変更計画を作成する。
export async function prepareChannelLockPlans(
  guild: Guild,
  botUserId: string,
  modlogChannelId: string,
): Promise<{
  snapshotChannels: Record<string, RaidChannelSnapshot>;
  plans: ChannelLockPlanEntry[];
}> {
  const fetched = await guild.channels.fetch();
  const snapshotChannels: Record<string, RaidChannelSnapshot> = {};
  const plans: ChannelLockPlanEntry[] = [];

  for (const channel of fetched.values()) {
    if (!isLockableGuildChannel(channel)) {
      continue;
    }

    const plan = buildChannelLockPlan(readChannelOverwrites(channel), {
      everyoneRoleId: guild.id,
      botUserId,
      allowBotSend: channel.id === modlogChannelId,
    });
    snapshotChannels[channel.id] = plan.snapshot;
    plans.push({
      channel,
      nextOverwrites: plan.nextOverwrites,
      changed: plan.changed,
    });
  }

  return { snapshotChannels, plans };
}

// 計画どおりに全チャンネルの投稿権限をロックする（1チャンネル1回の API 呼び出し）。
export async function applyChannelLockPlans(
  guildId: string,
  plans: readonly ChannelLockPlanEntry[],
  log: pino.Logger,
): Promise<{ lockedCount: number; failedChannels: RaidChannelFailure[] }> {
  let lockedCount = 0;
  const failedChannels: RaidChannelFailure[] = [];

  for (const plan of plans) {
    if (!plan.changed) {
      lockedCount += 1;
      continue;
    }
    try {
      await plan.channel.permissionOverwrites.set(plan.nextOverwrites, RAID_ACTIVATE_REASON);
      lockedCount += 1;
    } catch (err) {
      const reason = errorMessage(err);
      log.warn({ err, guildId, channelId: plan.channel.id }, "raid mode channel lock failed");
      failedChannels.push({ id: plan.channel.id, name: plan.channel.name, error: reason });
    }
  }

  return { lockedCount, failedChannels };
}

// 再起動時に、発動時に記録した上書きだけロックをやり直す。発動中に管理者が足した許可は外さない。
export async function reapplyChannelLocksFromSnapshot(
  guild: Guild,
  snapshotChannels: Record<string, RaidChannelSnapshot>,
  botUserId: string,
  modlogChannelId: string,
  log: pino.Logger,
): Promise<RaidChannelFailure[]> {
  const fetched = await guild.channels.fetch();
  const failedChannels: RaidChannelFailure[] = [];

  for (const [channelId, channelSnapshot] of Object.entries(snapshotChannels)) {
    const channel = fetched.get(channelId) ?? null;
    if (!isLockableGuildChannel(channel)) {
      continue;
    }

    const relockIds = new Set(channelSnapshot.overwrites.map((overwrite) => overwrite.id));
    const plan = buildChannelLockPlan(readChannelOverwrites(channel), {
      everyoneRoleId: guild.id,
      botUserId,
      allowBotSend: channel.id === modlogChannelId && relockIds.has(botUserId),
      relockIds,
    });
    if (!plan.changed) {
      continue;
    }

    try {
      await channel.permissionOverwrites.set(plan.nextOverwrites, RAID_ACTIVATE_REASON);
    } catch (err) {
      const reason = errorMessage(err);
      log.warn({ err, guildId: guild.id, channelId: channel.id }, "raid mode ready channel lock failed");
      failedChannels.push({ id: channel.id, name: channel.name, error: reason });
    }
  }

  return failedChannels;
}

// スナップショットに残っているチャンネルの権限を復元し、失敗したチャンネルだけを残して返す。
export async function restoreChannelsFromSnapshot(
  guild: Guild,
  snapshotChannels: Record<string, RaidChannelSnapshot>,
  log: pino.Logger,
): Promise<{
  restoredCount: number;
  failedChannels: RaidChannelFailure[];
  remainingChannels: Record<string, RaidChannelSnapshot>;
}> {
  const fetchedChannels = await guild.channels.fetch();
  const fetchedRoles = await guild.roles.fetch().catch((err) => {
    log.warn({ err, guildId: guild.id }, "raid mode roles fetch failed; using cache");
    return guild.roles.cache;
  });
  const existingRoleIds = new Set<string>(fetchedRoles.keys());

  let restoredCount = 0;
  const failedChannels: RaidChannelFailure[] = [];
  const remainingChannels: Record<string, RaidChannelSnapshot> = {};

  for (const [channelId, channelSnapshot] of Object.entries(snapshotChannels)) {
    const channel = fetchedChannels.get(channelId) ?? null;
    if (!isLockableGuildChannel(channel)) {
      continue;
    }

    const plan = computeRestoredOverwrites(
      readChannelOverwrites(channel),
      channelSnapshot,
      existingRoleIds,
    );
    if (!plan.changed) {
      restoredCount += 1;
      continue;
    }

    try {
      await channel.permissionOverwrites.set(plan.nextOverwrites, RAID_DEACTIVATE_REASON);
      restoredCount += 1;
    } catch (err) {
      const reason = errorMessage(err);
      log.warn({ err, guildId: guild.id, channelId: channel.id }, "raid mode channel restore failed");
      failedChannels.push({ id: channel.id, name: channel.name, error: reason });
      remainingChannels[channelId] = channelSnapshot;
    }
  }

  return { restoredCount, failedChannels, remainingChannels };
}
