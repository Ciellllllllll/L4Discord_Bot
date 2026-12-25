import { GuildFeature, type Guild, type GuildMember } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import type { RaidSessionPhase } from "../../core/db/types.js";
import { getMergedAutoModSettings } from "./autoModerationSettings.js";
import {
  applyChannelLockPlans,
  prepareChannelLockPlans,
  reapplyChannelLocksFromSnapshot,
  restoreChannelsFromSnapshot,
  type RaidChannelFailure,
} from "./raidChannelSync.js";
import {
  enqueueRaidKickModlog,
  flushAllRaidKickModlogs,
  flushRaidKickModlog,
  sendRaidModlog,
} from "./raidModlog.js";
import { getMissingRaidBotPermissions } from "./raidPermissions.js";
import {
  deleteRaidSession,
  getRaidSession,
  updateRaidSessionState,
  upsertRaidSession,
  type RaidSession,
} from "./raidSessionRepo.js";

// 大量 Kick では Discord のレート制限で順番待ちになるため、退出イベントが届くまで長めに覚えておく。
const KICK_TRACK_TTL_MS = 15 * 60_000;
const RAID_KICK_REASON = "Raidモード発動中の参加者を自動Kick";

export type RaidModeDeps = Pick<CoreDeps, "config" | "automodDb" | "client" | "log">;

export type ActivateRaidModeResult = {
  ok: boolean;
  status: "activated" | "already_active" | "restoring" | "missing_permissions";
  missingPermissions?: string[];
  inviteError?: string;
  lockedCount: number;
  failedChannels: RaidChannelFailure[];
};

export type DeactivateRaidModeResult = {
  ok: boolean;
  status: "deactivated" | "partial_failure" | "not_active";
  inviteError?: string;
  restoredCount: number;
  failedChannels: RaidChannelFailure[];
};

const activeSessions = new Map<string, { phase: RaidSessionPhase; startedAt: Date }>();
const guildQueues = new Map<string, Promise<unknown>>();
const recentKickedMembers = new Map<string, number>();

// ギルド単位で発動・終了・再起動復旧が同時に走らないよう直列化する。
function runSerialized<T>(guildId: string, task: () => Promise<T>): Promise<T> {
  const previous = guildQueues.get(guildId) ?? Promise.resolve();
  const next = previous.then(task, task);
  // 失敗は呼び出し元へ返すため、待ち行列には失敗しない Promise を残す。
  const settled = next.then(() => undefined, () => undefined);
  guildQueues.set(guildId, settled);
  void settled.then(() => {
    if (guildQueues.get(guildId) === settled) {
      guildQueues.delete(guildId);
    }
  });
  return next;
}

function pruneExpiredKickedMembers(nowMs: number): void {
  for (const [key, recordedAt] of recentKickedMembers.entries()) {
    if (nowMs - recordedAt > KICK_TRACK_TTL_MS) {
      recentKickedMembers.delete(key);
    }
  }
}

function markRaidKickedMember(guildId: string, userId: string, nowMs = Date.now()): void {
  pruneExpiredKickedMembers(nowMs);
  recentKickedMembers.set(`${guildId}:${userId}`, nowMs);
}

function unmarkRaidKickedMember(guildId: string, userId: string): void {
  recentKickedMembers.delete(`${guildId}:${userId}`);
}

// guildMemberRemove 側で Raidモードによる Kick かどうかを判定し、一致すれば消費する。
export function consumeRaidKickedMember(guildId: string, userId: string, nowMs = Date.now()): boolean {
  pruneExpiredKickedMembers(nowMs);
  const key = `${guildId}:${userId}`;
  if (!recentKickedMembers.has(key)) {
    return false;
  }
  recentKickedMembers.delete(key);
  return true;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function resolveModlogChannelId(ctx: RaidModeDeps, guildId: string): Promise<string> {
  const settings = await getMergedAutoModSettings(ctx, guildId).catch((err) => {
    ctx.log.warn({ err, guildId }, "failed to load automod settings for modlogChannelId");
    return null;
  });
  return settings?.modlogChannelId.trim() ?? "";
}

// 1人のメンバーを Raidモードとして Kick し、Modlog の5秒バッチへ積む。
async function kickMemberForRaid(member: GuildMember, ctx: RaidModeDeps): Promise<boolean> {
  if (member.id === ctx.client.user?.id) {
    return false;
  }

  markRaidKickedMember(member.guild.id, member.id);
  try {
    await member.kick(RAID_KICK_REASON);
  } catch (err) {
    unmarkRaidKickedMember(member.guild.id, member.id);
    const reason = errorMessage(err);
    ctx.log.warn({ err, guildId: member.guild.id, userId: member.id }, "raid mode kick failed");
    await sendRaidModlog(
      ctx,
      member.guild.id,
      "[Raidモード] 参加者のKickに失敗しました",
      [`${member.user.tag} (${member.id}): ${reason}`],
    );
    return false;
  }

  enqueueRaidKickModlog(ctx, member.guild.id, `${member.user.tag} (${member.id})`);
  return true;
}

// Raidモードを発動する。DB 保存を最初に行い、直後から参加者 Kick を有効化する。
export function activateRaidMode(
  ctx: RaidModeDeps,
  guild: Guild,
  operatorUserId: string,
  startedAtOverride?: Date,
): Promise<ActivateRaidModeResult> {
  return runSerialized(guild.id, async () => {
    const existing = await getRaidSession(ctx.automodDb, guild.id);
    if (existing) {
      activeSessions.set(guild.id, { phase: existing.phase, startedAt: existing.startedAt });
      const status = existing.phase === "restoring" ? "restoring" : "already_active";
      return { ok: false, status, lockedCount: 0, failedChannels: [] };
    }

    // Bot の権限を確認し、不足していれば何も変更せずに通知して終了する。
    const me = guild.members.me ?? (await guild.members.fetchMe());
    const missingPermissions = getMissingRaidBotPermissions(me.permissions);
    if (missingPermissions.length > 0) {
      await sendRaidModlog(
        ctx,
        guild.id,
        "[Raidモード] 権限不足のため発動を中止しました",
        [
          `操作者: <@${operatorUserId}> (${operatorUserId})`,
          `不足権限: ${missingPermissions.join(", ")}`,
        ],
      );
      return { ok: false, status: "missing_permissions", missingPermissions, lockedCount: 0, failedChannels: [] };
    }

    // 変更前に全チャンネルのスナップショットと招待停止状態を収集し、DB へ保存する。
    const modlogChannelId = await resolveModlogChannelId(ctx, guild.id);
    const { snapshotChannels, plans } = await prepareChannelLockPlans(guild, me.id, modlogChannelId);
    const invitesWerePaused = guild.features.includes(GuildFeature.InvitesDisabled);
    const startedAt = startedAtOverride ?? new Date();
    const session: RaidSession = {
      guildId: guild.id,
      phase: "active",
      startedAt,
      startedBy: operatorUserId,
      invitesWerePaused,
      permissionSnapshot: { channels: snapshotChannels },
    };

    await upsertRaidSession(ctx.automodDb, session);
    activeSessions.set(guild.id, { phase: "active", startedAt });

    // 招待を一時停止する。失敗しても処理を続行する。
    let inviteError: string | undefined;
    try {
      await guild.disableInvites(true);
    } catch (err) {
      inviteError = errorMessage(err);
      ctx.log.warn({ err, guildId: guild.id }, "raid mode disableInvites failed");
    }

    // 全チャンネルの投稿権限をロックし、結果を Modlog へ通知する。
    const { lockedCount, failedChannels } = await applyChannelLockPlans(guild.id, plans, ctx.log);
    const modlogLines = [
      `操作者: <@${operatorUserId}> (${operatorUserId})`,
      inviteError
        ? `招待停止: 失敗 (${inviteError})`
        : invitesWerePaused
          ? "招待停止: 完了（発動前から停止済み）"
          : "招待停止: 完了",
      `チャンネルロック: 成功 ${lockedCount}件 / 失敗 ${failedChannels.length}件`,
      ...failedChannels.map((ch) => `- 失敗: #${ch.name} (${ch.id}): ${ch.error}`),
    ];
    await sendRaidModlog(ctx, guild.id, "[Raidモード] 発動しました", modlogLines);

    return {
      ok: true,
      status: "activated",
      inviteError,
      lockedCount,
      failedChannels,
    };
  });
}

// 復元処理の本体。手動終了と再起動時の復元再開で共有する。
async function runRestoreSession(
  ctx: RaidModeDeps,
  guild: Guild,
  session: RaidSession,
  operatorUserId: string | null,
): Promise<DeactivateRaidModeResult> {
  // まず Kick を止め、DB 上も restoring に移行する。
  activeSessions.set(guild.id, { phase: "restoring", startedAt: session.startedAt });
  if (session.phase !== "restoring") {
    await updateRaidSessionState(ctx.automodDb, guild.id, "restoring", session.permissionSnapshot);
  }
  await flushRaidKickModlog(guild.id);

  // 発動前から止まっていなかった場合のみ招待を再開する。
  let invitesRestored = session.permissionSnapshot.invitesRestored === true;
  let inviteError: string | undefined;
  if (!session.invitesWerePaused && !invitesRestored) {
    try {
      await guild.disableInvites(false);
      invitesRestored = true;
    } catch (err) {
      inviteError = errorMessage(err);
      ctx.log.warn({ err, guildId: guild.id }, "raid mode enable invites failed");
    }
  }

  // スナップショットに残っているチャンネルを復元する。
  const { restoredCount, failedChannels, remainingChannels } = await restoreChannelsFromSnapshot(
    guild,
    session.permissionSnapshot.channels,
    ctx.log,
  );

  // すべて戻せたら DB の行を削除し、一部失敗したら残りの情報だけを DB へ残す。
  const invitesDone = session.invitesWerePaused || invitesRestored;
  const allRestored = invitesDone && Object.keys(remainingChannels).length === 0;

  if (allRestored) {
    await deleteRaidSession(ctx.automodDb, guild.id);
    activeSessions.delete(guild.id);
  } else {
    await updateRaidSessionState(ctx.automodDb, guild.id, "restoring", {
      channels: remainingChannels,
      invitesRestored: invitesRestored ? true : undefined,
    });
    activeSessions.set(guild.id, { phase: "restoring", startedAt: session.startedAt });
  }

  // Modlog へ終了・復元結果を送信する。
  const inviteStatusLine = session.invitesWerePaused
    ? "招待再開: スキップ（発動前から停止済み）"
    : inviteError
      ? `招待再開: 失敗 (${inviteError})`
      : "招待再開: 完了";
  const operatorLine = operatorUserId
    ? `操作者: <@${operatorUserId}> (${operatorUserId})`
    : "操作者: Bot 再起動による復元再開";
  await sendRaidModlog(
    ctx,
    guild.id,
    allRestored ? "[Raidモード] 終了・復元が完了しました" : "[Raidモード] 復元が一部失敗しました（再実行可能）",
    [
      operatorLine,
      inviteStatusLine,
      `チャンネル復元: 成功 ${restoredCount}件 / 失敗 ${failedChannels.length}件`,
      ...failedChannels.map((ch) => `- 失敗: #${ch.name} (${ch.id}): ${ch.error}`),
    ],
  );

  return {
    ok: allRestored,
    status: allRestored ? "deactivated" : "partial_failure",
    inviteError,
    restoredCount,
    failedChannels,
  };
}

// Raidモードを手動終了し、招待と権限を復元する。
export function deactivateRaidMode(
  ctx: RaidModeDeps,
  guild: Guild,
  operatorUserId: string,
): Promise<DeactivateRaidModeResult> {
  return runSerialized(guild.id, async () => {
    const session = await getRaidSession(ctx.automodDb, guild.id);
    if (!session) {
      activeSessions.delete(guild.id);
      return {
        ok: false,
        status: "not_active",
        restoredCount: 0,
        failedChannels: [],
      };
    }
    return runRestoreSession(ctx, guild, session, operatorUserId);
  });
}

// 発動中に参加したメンバーを Kick する（guildMemberAdd から呼ばれる）。
export async function handleRaidMemberAdd(member: GuildMember, ctx: RaidModeDeps): Promise<boolean> {
  const state = activeSessions.get(member.guild.id);
  if (!state || state.phase !== "active") {
    return false;
  }
  return kickMemberForRaid(member, ctx);
}

// Bot 起動時に DB を確認し、発動中の継続または復元途中の再開を行う。
export function reconcileRaidModeOnReady(ctx: RaidModeDeps, guild: Guild): Promise<void> {
  return runSerialized(guild.id, async () => {
    const session = await getRaidSession(ctx.automodDb, guild.id);
    if (!session) {
      activeSessions.delete(guild.id);
      return;
    }

    if (session.phase === "restoring") {
      await runRestoreSession(ctx, guild, session, null);
      return;
    }

    // 先に発動状態をメモリへ戻し、これから参加する人の Kick を有効にする。
    activeSessions.set(guild.id, { phase: "active", startedAt: session.startedAt });
    const failures: string[] = [];

    // 招待が止まっていなければ停止し、途中で終わっていたロックをやり直す。
    if (!guild.features.includes(GuildFeature.InvitesDisabled)) {
      try {
        await guild.disableInvites(true);
      } catch (err) {
        ctx.log.warn({ err, guildId: guild.id }, "raid mode ready disableInvites failed");
        failures.push(`招待停止: 失敗 (${errorMessage(err)})`);
      }
    }

    const me = guild.members.me ?? (await guild.members.fetchMe());
    const failedChannels = await reapplyChannelLocksFromSnapshot(
      guild,
      session.permissionSnapshot.channels,
      me.id,
      await resolveModlogChannelId(ctx, guild.id),
      ctx.log,
    );
    for (const ch of failedChannels) {
      failures.push(`- チャンネルロック失敗: #${ch.name} (${ch.id}): ${ch.error}`);
    }

    // Bot の停止中に参加した人（発動時刻より後の参加者）を Kick する。
    try {
      const members = await guild.members.fetch();
      const startedAtMs = session.startedAt.getTime();
      for (const member of members.values()) {
        if (member.joinedTimestamp !== null && member.joinedTimestamp > startedAtMs) {
          await kickMemberForRaid(member, ctx);
        }
      }
    } catch (err) {
      ctx.log.warn({ err, guildId: guild.id }, "raid mode ready member fetch failed");
      failures.push(`停止中の参加者の確認: 失敗 (${errorMessage(err)})`);
    }

    if (failures.length > 0) {
      await sendRaidModlog(ctx, guild.id, "[Raidモード] 再起動時の再開で一部失敗しました", failures);
    }
  });
}

// Bot 停止時に溜まっている Kick ログを送り、タイマーを解放する。
export async function shutdownRaidModeRuntime(): Promise<void> {
  await flushAllRaidKickModlogs();
}

// テスト間でモジュール内の状態を初期化する。
export function resetRaidModeRuntimeForTests(): void {
  activeSessions.clear();
  guildQueues.clear();
  recentKickedMembers.clear();
}
