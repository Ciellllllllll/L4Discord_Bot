import { componentCardsPayload } from "../../core/componentCard.js";
import {
  AuditLogEvent,
  type Channel,
  type Guild,
  type GuildBan,
  type GuildMember,
  type PartialGuildMember,
  type TextChannel,
  type User,
} from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { normalizeSnowflake } from "../../core/snowflake.js";
import { TtlStore } from "../../core/ttlStore.js";
import { createPendingAppealStartContext } from "../appeals/appealPending.js";
import { insertDetecterIncident } from "./detecterIncidentRepo.js";
import { resolveModLogChannelId } from "./modLog.js";
import {
  extractPublicExecutionApprover,
  findAuditLogForTarget,
  safeText,
  type AuditLookupResult,
} from "./detecterAudit.js";
import {
  buildPunishmentLogCard,
  buildReasonButtonRow,
  viewFromEvent,
  viewFromTimeoutRecord,
  type PunishmentEvent,
  type PunishmentType,
} from "./detecterCards.js";
import { insertTimeoutRecord, updateTimeoutRecord, type TimeoutRecordPatch } from "./detecterTimeoutRecordRepo.js";
import { DetecterTimeoutSync } from "./detecterTimeoutSync.js";

// DetecterService が使う依存。
export type DetecterServiceDeps = Pick<CoreDeps, "config" | "log" | "client" | "db">;

export const DETECTER_REASON_INPUT_ID = "detecter_reason_text";
export type { AuditLookupResult, PunishmentEvent };

function timeoutUntil(member: GuildMember | PartialGuildMember): Date | null {
  const until = member.communicationDisabledUntil;
  return until ? new Date(until) : null;
}

let serviceInstance: DetecterService | undefined;

export function getDetecterService(ctx: DetecterServiceDeps): DetecterService {
  if (!serviceInstance) serviceInstance = new DetecterService(ctx);
  return serviceInstance;
}

export function shutdownDetecterService(): void {
  serviceInstance?.dispose();
  serviceInstance = undefined;
}

export class DetecterService {
  private readonly pendingEvents: TtlStore<PunishmentEvent>;
  private readonly processedAuditIds = new TtlStore<true>(2 * 60 * 60 * 1000);
  private readonly recentKeys = new TtlStore<number>(10 * 60 * 1000);
  private readonly cleanupTimer: NodeJS.Timeout;
  private readonly timeoutSync: DetecterTimeoutSync;

  constructor(private readonly ctx: DetecterServiceDeps) {
    this.pendingEvents = new TtlStore<PunishmentEvent>(ctx.config.DETECTER_PROMPT_TIMEOUT_SEC * 1000);
    this.timeoutSync = new DetecterTimeoutSync(ctx, (eventId) => {
      const event = this.pendingEvents.get(eventId);
      return event !== null && !event.reasonButtonFired;
    });
    this.cleanupTimer = setInterval(() => {
      this.pendingEvents.sweep();
      this.processedAuditIds.sweep();
      this.recentKeys.sweep();
    }, 30 * 1000);
    this.cleanupTimer.unref?.();
  }

  dispose(): void {
    clearInterval(this.cleanupTimer);
    this.timeoutSync.stop();
  }

  // 処罰の記録: 実際のタイムアウトとの同期を始める。
  async startTimeoutSync(): Promise<void> {
    await this.timeoutSync.start();
  }

  getPendingEvent(eventId: string): PunishmentEvent | undefined {
    return this.pendingEvents.get(eventId) ?? undefined;
  }

  private isRecentDuplicate(input: {
    guildId: string;
    userId: string;
    punishmentType: string;
    timeoutEnd: number;
  }): boolean {
    const now = Date.now();
    const bucket = Math.floor(now / 1000 / 15);
    const key = `${input.guildId}:${input.userId}:${input.punishmentType}:${input.timeoutEnd}:${bucket}`;
    const prev = this.recentKeys.get(key);
    this.recentKeys.set(key, now);
    return prev !== null && now - prev < 15 * 1000;
  }

  private async lookupAuditLog(input: {
    guild: Guild;
    action: AuditLogEvent;
    targetUserId: string;
    requireTimeoutChange?: boolean;
  }): Promise<AuditLookupResult | null> {
    return findAuditLogForTarget({
      ...input,
      auditWindowSec: this.ctx.config.DETECTER_AUDIT_WINDOW_SEC,
      defaultReasonText: this.ctx.config.DETECTER_DEFAULT_REASON_TEXT,
      isProcessedAuditId: (auditId) => this.processedAuditIds.has(auditId),
      warn: (meta, msg) => this.ctx.log.warn(meta, msg),
      debug: (meta, msg) => this.ctx.log.debug(meta, msg),
    });
  }

  private async resolveUser(userId: string): Promise<User | null> {
    const id = normalizeSnowflake(userId);
    if (!id) return null;
    return this.ctx.client.users.cache.get(id) ?? this.ctx.client.users.fetch(id).catch(() => null);
  }

  private async resolveActorForPrompt(input: {
    guild: Guild;
    actorId: string;
    auditReason: string;
  }): Promise<{ actorId: string; strictActor: boolean }> {
    if (input.actorId) {
      const actor = await this.resolveUser(input.actorId);
      if (actor && !actor.bot) {
        return { actorId: input.actorId, strictActor: true };
      }
    }

    const approvedById = extractPublicExecutionApprover(input.auditReason);
    if (approvedById) {
      const user = await this.resolveUser(approvedById);
      if (user) {
        return { actorId: approvedById, strictActor: true };
      }
    }

    for (const fallbackId of [input.guild.ownerId, normalizeSnowflake(this.ctx.config.OWNER_ID) ?? ""]) {
      if (!fallbackId) continue;
      const owner = await this.resolveUser(fallbackId);
      if (owner) {
        return { actorId: owner.id, strictActor: false };
      }
    }

    return { actorId: "", strictActor: false };
  }

  private async resolveLoggerChannel(guild: Guild): Promise<TextChannel | null> {
    const chId = resolveModLogChannelId(this.ctx.config);
    if (!chId) return null;

    let channel: Channel | undefined = guild.channels.cache.get(chId);
    if (!channel) {
      channel = (await this.ctx.client.channels.fetch(chId).catch(() => null)) ?? undefined;
    }
    if (!channel?.isTextBased()) return null;
    if ("guildId" in channel && String(channel.guildId) !== String(guild.id)) return null;
    return channel as TextChannel;
  }

  // 処罰の記録: 理由の入力後、ログに理由を載せて入力ボタンを外す。
  private async finalizeReasonPrompt(event: PunishmentEvent, reasonText: string): Promise<void> {
    if (event.punishmentType === "timeout") {
      const record = await this.patchTimeoutRecord(event, { reason: reasonText, needs_refresh: true });
      if (record) {
        await this.timeoutSync.refreshMessages(record);
        return;
      }
    }

    if (!event.promptChannelId || !event.promptMessageId) return;
    const channel = await this.ctx.client.channels.fetch(event.promptChannelId).catch(() => null);
    if (!channel?.isTextBased()) return;

    const card = buildPunishmentLogCard(viewFromEvent(event, reasonText), false);
    await (channel as TextChannel).messages
      .edit(event.promptMessageId, { ...componentCardsPayload([card]), allowedMentions: { parse: [] } })
      .catch((err) => this.ctx.log.warn({ err }, "detecter: reason prompt update failed"));
  }

  // 処罰の記録: タイムアウトの記録を更新する。保存の失敗で処罰の通知までは止めない。
  private async patchTimeoutRecord(event: PunishmentEvent, patch: TimeoutRecordPatch) {
    if (event.punishmentType !== "timeout") return undefined;
    try {
      return await updateTimeoutRecord(this.ctx, event.eventId, patch);
    } catch (err) {
      this.ctx.log.warn({ err, eventId: event.eventId }, "detecter: timeout record update failed");
      return undefined;
    }
  }

  // 処罰の記録: ログを送る。理由の入力待ちのときだけ、実行者に通知してボタンを付ける。
  private async sendPunishmentLog(event: PunishmentEvent, isWaitingForReason: boolean): Promise<boolean> {
    const guild = this.ctx.client.guilds.cache.get(event.guildId);
    if (!guild) return false;

    const channel = await this.resolveLoggerChannel(guild);
    if (!channel) {
      this.ctx.log.warn(
        { guildId: event.guildId, channelId: resolveModLogChannelId(this.ctx.config) },
        "detecter: mod log / logger channel not found or inaccessible",
      );
      return false;
    }

    const reason = isWaitingForReason ? null : event.detectedReason;
    const card = buildPunishmentLogCard(viewFromEvent(event, reason), isWaitingForReason);
    const rows = isWaitingForReason ? [buildReasonButtonRow(event.eventId)] : [];
    try {
      const sent = await channel.send({
        ...componentCardsPayload([card], rows),
        allowedMentions: { users: isWaitingForReason ? [event.actorUserId] : [], roles: [], parse: [] },
      });
      event.promptChannelId = channel.id;
      event.promptMessageId = sent.id;
    } catch (err) {
      this.ctx.log.warn({ err }, "detecter: failed to send punishment log");
      return false;
    }

    await this.patchTimeoutRecord(event, {
      log_channel_id: event.promptChannelId,
      log_message_id: event.promptMessageId,
    });
    return true;
  }

  private async insertIncidentAndDmTarget(event: PunishmentEvent, finalReason: string): Promise<boolean> {
    const target = await this.resolveUser(event.targetUserId);
    if (!target) {
      this.ctx.log.warn({ targetId: event.targetUserId }, "detecter: target user not found");
      return false;
    }

    const cfg = this.ctx.config;
    const auditKey = event.auditId || `synthetic:${event.eventId}`;
    const reason = safeText(finalReason, cfg.DETECTER_DEFAULT_REASON_TEXT);

    let row: { id: string } | undefined;
    try {
      row = await insertDetecterIncident(this.ctx, {
        guildId: event.guildId,
        auditEntryId: auditKey,
        executorId: event.actorUserId || normalizeSnowflake(cfg.OWNER_ID) || "unknown",
        targetId: event.targetUserId,
        actionType: event.punishmentType,
        reason,
      });
    } catch (err) {
      this.ctx.log.warn({ err, auditKey }, "detecter: insert incident failed");
    }

    const appealCtxId = createPendingAppealStartContext({
      guildId: event.guildId,
      userId: event.targetUserId,
      timeoutStart: event.timeoutStart,
      timeoutEnd: event.timeoutEnd,
      punishmentType: event.punishmentType,
      punishmentReason: reason,
      detecterIncidentId: row?.id ?? null,
    });
    const record = await this.patchTimeoutRecord(event, { reason, appeal_context_id: appealCtxId });

    try {
      const view = record ? viewFromTimeoutRecord(record) : viewFromEvent(event, reason);
      const sent = await target.send(await this.timeoutSync.buildDmPayload(event.guildId, view, appealCtxId));
      await this.patchTimeoutRecord(event, { dm_message_id: sent.id });
      return true;
    } catch (err) {
      this.ctx.log.warn({ err, targetId: event.targetUserId }, "detecter: target DM failed");
      return false;
    }
  }

  async submitModeratorReason(
    moderatorUserId: string,
    eventId: string,
    moderatorReason: string,
  ): Promise<{ message: string }> {
    const event = this.pendingEvents.get(eventId);
    if (!event) return { message: "このイベントは期限切れか、既に処理済みです。" };
    if (moderatorUserId !== event.actorUserId) {
      return { message: "処罰を実行したユーザーのみ理由を送信できます。" };
    }
    if (event.reasonButtonFired) return { message: "この理由入力は既に処理済みです。" };

    event.reasonButtonFired = true;
    const reasonText = safeText(moderatorReason, event.detectedReason);
    const ok = await this.timeoutSync.runForTarget(event.targetUserId, async () => {
      const isSent = await this.insertIncidentAndDmTarget(event, reasonText);
      await this.finalizeReasonPrompt(event, reasonText);
      return isSent;
    });
    this.pendingEvents.delete(eventId);

    return {
      message: ok ? "理由を記録し、本人に通知しました。" : "理由は入力されましたが、本人に通知できませんでした。",
    };
  }

  private async registerPunishment(input: {
    guild: Guild;
    targetUser: User;
    punishmentType: PunishmentType;
    timeoutEndDt: Date | null;
    auditResult: AuditLookupResult | null;
  }): Promise<void> {
    const { guild, targetUser, punishmentType, timeoutEndDt, auditResult } = input;
    const cfg = this.ctx.config;
    const now = new Date();
    const timeoutStart = Math.floor(now.getTime() / 1000);
    const timeoutEndDate = timeoutEndDt ?? new Date(now.getTime() + cfg.DETECTER_DEFAULT_APPEAL_WINDOW_SEC * 1000);
    let timeoutEnd = Math.floor(timeoutEndDate.getTime() / 1000);
    if (timeoutEnd <= timeoutStart) timeoutEnd = timeoutStart + 60;

    const auditActorId = auditResult ? (normalizeSnowflake(auditResult.actorId) ?? "") : "";
    const auditReason = auditResult?.reason ?? cfg.DETECTER_DEFAULT_REASON_TEXT;
    const hasExplicitAuditReason = auditResult?.hasExplicitAuditReason ?? false;
    const actor = await this.resolveActorForPrompt({ guild, actorId: auditActorId, auditReason });

    const auditId = auditResult ? (normalizeSnowflake(auditResult.auditId) ?? "") : "";
    if (auditId) this.processedAuditIds.set(auditId, true);

    if (this.isRecentDuplicate({ guildId: guild.id, userId: targetUser.id, punishmentType, timeoutEnd })) return;

    const eventId = `${guild.id}:${targetUser.id}:${punishmentType}:${timeoutStart}:${timeoutEnd}`;
    const event: PunishmentEvent = {
      eventId,
      punishmentType,
      guildId: guild.id,
      targetUserId: normalizeSnowflake(targetUser.id) ?? "",
      actorUserId: normalizeSnowflake(actor.actorId) ?? "",
      detectedReason: safeText(auditReason, cfg.DETECTER_DEFAULT_REASON_TEXT),
      timeoutStart,
      timeoutEnd,
      promptChannelId: "",
      promptMessageId: "",
      reasonButtonFired: false,
      createdAt: now,
      auditId,
    };

    const hasActor = Boolean(actor.actorId && actor.strictActor);
    const isWaitingForReason = hasActor && !hasExplicitAuditReason;
    if (punishmentType === "timeout") {
      await this.saveTimeoutRecord(event, timeoutEndDate, isWaitingForReason);
    }

    if (isWaitingForReason) {
      this.pendingEvents.set(eventId, event);
      const isSent = await this.sendPunishmentLog(event, true);
      if (isSent) return;
      this.pendingEvents.delete(eventId);
    } else if (hasActor) {
      await this.sendPunishmentLog(event, false);
    }
    await this.insertIncidentAndDmTarget(event, event.detectedReason);
  }

  // 処罰の記録: 後で投稿を書き換えるための記録を保存する。失敗しても処罰の通知は続ける。
  private async saveTimeoutRecord(
    event: PunishmentEvent,
    timeoutEnd: Date,
    isWaitingForReason: boolean,
  ): Promise<void> {
    try {
      await insertTimeoutRecord(this.ctx, {
        eventId: event.eventId,
        guildId: event.guildId,
        targetId: event.targetUserId,
        actorId: event.actorUserId,
        reason: isWaitingForReason ? null : event.detectedReason,
        timeoutEnd,
      });
    } catch (err) {
      this.ctx.log.warn({ err, eventId: event.eventId }, "detecter: insert timeout record failed");
    }
  }

  async onGuildBanAdd(ban: GuildBan): Promise<void> {
    try {
      if (ban.guild.id !== this.ctx.config.GUILD_ID) return;
      const audit = await this.lookupAuditLog({
        guild: ban.guild,
        action: AuditLogEvent.MemberBanAdd,
        targetUserId: ban.user.id,
      });
      await this.registerPunishment({
        guild: ban.guild,
        targetUser: ban.user,
        punishmentType: "ban",
        timeoutEndDt: null,
        auditResult: audit,
      });
    } catch (err) {
      this.ctx.log.error({ err }, "detecter: guildBanAdd");
    }
  }

  async onGuildMemberRemove(member: GuildMember | PartialGuildMember): Promise<void> {
    try {
      if (member.guild.id !== this.ctx.config.GUILD_ID) return;
      const m = member.partial ? await member.fetch().catch(() => null) : member;
      if (!m?.user) return;
      const audit = await this.lookupAuditLog({
        guild: m.guild,
        action: AuditLogEvent.MemberKick,
        targetUserId: m.id,
      });
      if (!audit) return;
      await this.registerPunishment({
        guild: m.guild,
        targetUser: m.user,
        punishmentType: "kick",
        timeoutEndDt: null,
        auditResult: audit,
      });
    } catch (err) {
      this.ctx.log.error({ err }, "detecter: guildMemberRemove (kick)");
    }
  }

  async onGuildMemberUpdate(before: GuildMember | PartialGuildMember, after: GuildMember | PartialGuildMember): Promise<void> {
    if (after.guild.id !== this.ctx.config.GUILD_ID) return;

    // 順番待ちの間に before / after の中身が変わりうるため、通知された時点の値を渡す。
    const beforeUntil = timeoutUntil(before);
    const afterUntil = timeoutUntil(after);
    await this.timeoutSync.runForTarget(after.id, () => this.processMemberUpdate(after, beforeUntil, afterUntil));
  }

  private async processMemberUpdate(
    after: GuildMember | PartialGuildMember,
    beforeUntil: Date | null,
    afterUntil: Date | null,
  ): Promise<void> {
    try {
      // 継続中の記録があれば、その投稿を書き換える。延長・短縮で新しい記録は作らない。
      if (await this.timeoutSync.handleMemberUpdate(after.guild, after.id, afterUntil)) return;

      // ゲートウェイの before/after を fetch で置き換えない。短縮・延長・初回適用を区別し、after に終了が載らないレースは監査で補う。
      const now = new Date();
      const afterHasActiveTimeout = Boolean(afterUntil && afterUntil > now);
      const communicationTimeoutEndChanged = !beforeUntil || !afterUntil || afterUntil.getTime() !== beforeUntil.getTime();
      const v2PrimaryOk = afterHasActiveTimeout && communicationTimeoutEndChanged;

      let audit = await this.lookupAuditLog({
        guild: after.guild,
        action: AuditLogEvent.MemberUpdate,
        targetUserId: after.id,
        requireTimeoutChange: true,
      });

      const auditEnd = audit?.communicationDisabledUntilFromAudit ?? null;
      let timeoutEndDt: Date | null = v2PrimaryOk ? afterUntil : null;
      if (!timeoutEndDt && auditEnd && auditEnd > now && (!beforeUntil || auditEnd > beforeUntil || !afterUntil)) {
        // 延長してすぐ解除された場合、監査ログには古い終了日時が残るため、実際の状態を確かめる。
        timeoutEndDt = await this.timeoutSync.fetchTimeoutEnd(after.guild, after.id);
      }
      if (!timeoutEndDt || timeoutEndDt <= now) return;

      if (!audit) {
        audit = await this.lookupAuditLog({
          guild: after.guild,
          action: AuditLogEvent.MemberUpdate,
          targetUserId: after.id,
          requireTimeoutChange: false,
        });
      }

      const targetUser = after.user ?? (await after.fetch().catch(() => null))?.user ?? null;
      if (!targetUser) return;

      await this.registerPunishment({
        guild: after.guild,
        targetUser,
        punishmentType: "timeout",
        timeoutEndDt,
        auditResult: audit,
      });
    } catch (err) {
      this.ctx.log.error({ err }, "detecter: guildMemberUpdate");
    }
  }
}
