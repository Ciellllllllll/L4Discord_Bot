import type { Guild, GuildMember, TextChannel } from "discord.js";
import { componentCardsPayload } from "../../core/componentCard.js";
import type { CoreDeps } from "../../core/deps.js";
import {
  DISCORD_API_CANNOT_SEND_TO_USER,
  DISCORD_API_UNKNOWN_USER,
  getDiscordErrorCode,
  isDiscordMissingResourceError,
} from "../../core/discordErrors.js";
import { getGuildSettingsData } from "../../core/guildSettings.js";
import { getPendingAppealStartContext } from "../appeals/appealPending.js";
import { buildAppealStartRows } from "../appeals/appealUi.js";
import {
  buildPunishmentLogCard,
  buildReasonButtonRow,
  buildTargetPunishmentDmCard,
  viewFromTimeoutRecord,
  type PunishmentCardView,
} from "./detecterCards.js";
import {
  findActiveTimeoutRecord,
  getTimeoutRecord,
  listDueTimeoutRecords,
  listUnsettledTimeoutRecords,
  updateTimeoutRecord,
  type TimeoutRecord,
} from "./detecterTimeoutRecordRepo.js";

// 処罰の記録: 投稿済みのログと DM を、Discord 上の実際のタイムアウトに合わせて書き換える。

type TimeoutSyncDeps = Pick<CoreDeps, "config" | "log" | "client" | "db">;

type TimeoutChange = Pick<TimeoutRecord, "status" | "timeout_end" | "ended_at">;

// 自然に終わったときは Discord から通知が来ないため、期限の来た記録をこの間隔で確認する。
const EXPIRED_CHECK_INTERVAL_MS = 30 * 1000;

// 届かなかった解除の通知と、失敗した書き換えを補うため、すべての記録をこの間隔で確認する。
const FULL_CHECK_INTERVAL_MS = 5 * 60 * 1000;

// Discord API のエラー番号: 対象がサーバーにいない。
const UNKNOWN_MEMBER_ERROR_CODE = 10_007;

// 保存済みの記録と実際の終了日時を比べ、変わった内容を返す。変わっていなければ null を返す。
export function resolveTimeoutChange(
  record: Pick<TimeoutRecord, "timeout_end">,
  actualEnd: Date | null,
  now: Date,
): TimeoutChange | null {
  // 継続中。終了日時が違えば、延長または短縮されている。
  if (actualEnd && actualEnd > now) {
    if (actualEnd.getTime() === record.timeout_end.getTime()) {
      return null;
    }
    return { status: "active", timeout_end: actualEnd, ended_at: null };
  }

  // 期限より前に終了日時が消えていれば、途中で解除されている。
  if (!actualEnd && record.timeout_end > now) {
    return { status: "released", timeout_end: record.timeout_end, ended_at: now };
  }
  const expiredAt = actualEnd ?? record.timeout_end;
  return { status: "expired", timeout_end: expiredAt, ended_at: expiredAt };
}

export class DetecterTimeoutSync {
  private readonly targetTasks = new Map<string, Promise<void>>();
  private expiredCheckTimer: NodeJS.Timeout | null = null;
  private fullCheckTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly ctx: TimeoutSyncDeps,
    private readonly isReasonPending: (eventId: string) => boolean,
  ) {}

  // 起動時にすべての継続中の記録を確認し、その後は期限の来たものを定期的に確認する。
  async start(): Promise<void> {
    // 定期確認の失敗は次の回でやり直すため、ログだけ残す。
    const logFailure = (err: unknown) => {
      this.ctx.log.warn({ err }, "detecter: timeout record check failed");
    };
    this.expiredCheckTimer ??= setInterval(() => {
      void this.syncDueRecords().catch(logFailure);
    }, EXPIRED_CHECK_INTERVAL_MS);
    this.fullCheckTimer ??= setInterval(() => {
      void this.syncAllRecords().catch(logFailure);
    }, FULL_CHECK_INTERVAL_MS);
    this.expiredCheckTimer.unref();
    this.fullCheckTimer.unref();
    await this.syncAllRecords();
  }

  stop(): void {
    if (this.expiredCheckTimer) {
      clearInterval(this.expiredCheckTimer);
      this.expiredCheckTimer = null;
    }
    if (this.fullCheckTimer) {
      clearInterval(this.fullCheckTimer);
      this.fullCheckTimer = null;
    }
  }

  // 同じ人への処理を順番に行う。監査ログの確認中に解除されても、記録の保存後に解除を反映できる。
  runForTarget<T>(targetId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.targetTasks.get(targetId) ?? Promise.resolve();
    const result = previous.then(task);
    const settled: Promise<void> = result.then(() => undefined, () => undefined).then(() => {
      if (this.targetTasks.get(targetId) === settled) {
        this.targetTasks.delete(targetId);
      }
    });
    this.targetTasks.set(targetId, settled);
    return result;
  }

  async fetchTimeoutEnd(guild: Guild, targetId: string): Promise<Date | null> {
    const member: GuildMember = await guild.members.fetch({ user: targetId, force: true });
    return member.communicationDisabledUntil;
  }

  // メンバーの変更通知を、継続中の記録へ反映する。新しいタイムアウトとして扱うべきときは false を返す。
  async handleMemberUpdate(
    guild: Guild,
    targetId: string,
    observedEnd: Date | null,
  ): Promise<boolean> {
    let record: TimeoutRecord | undefined;
    try {
      record = await findActiveTimeoutRecord(this.ctx, guild.id, targetId);
    } catch (err) {
      // 記録を読めなくても、新しいタイムアウトの通知は続ける。
      this.ctx.log.warn({ err, targetId }, "detecter: timeout record lookup failed");
    }
    if (!record) {
      return false;
    }

    // 前のタイムアウトの期限が過ぎた後に、新しいタイムアウトが付いた。
    const now = new Date();
    if (observedEnd && observedEnd > now && record.timeout_end <= now) {
      await this.applyChange(record, {
        status: "expired",
        timeout_end: record.timeout_end,
        ended_at: record.timeout_end,
      });
      return false;
    }

    if (observedEnd?.getTime() !== record.timeout_end.getTime()) {
      await this.syncRecord(guild, record);
    }
    return true;
  }

  // 保存済みの記録をもとに、ログと DM を書き換える。
  async refreshMessages(record: TimeoutRecord): Promise<void> {
    const isLogDone = await this.tryRefresh(record, () => this.refreshLog(record));
    const isDmDone = await this.tryRefresh(record, () => this.refreshDm(record));
    if (!isLogDone || !isDmDone) {
      return;
    }

    // 印を消せなくても、次の確認で同じ内容に書き換えるだけで済む。
    await updateTimeoutRecord(this.ctx, record.event_id, { needs_refresh: false }).catch((err) => {
      this.ctx.log.warn({ err, eventId: record.event_id }, "detecter: refresh mark update failed");
    });
  }

  // 投稿を書き換え、やり直しが不要なら true を返す。投稿の削除や、本人に送れない場合はやり直さない。
  private async tryRefresh(record: TimeoutRecord, refresh: () => Promise<void>): Promise<boolean> {
    try {
      await refresh();
      return true;
    } catch (err) {
      this.ctx.log.warn({ err, eventId: record.event_id }, "detecter: timeout message update failed");
      const code = getDiscordErrorCode(err);
      return isDiscordMissingResourceError(err)
        || code === DISCORD_API_CANNOT_SEND_TO_USER
        || code === DISCORD_API_UNKNOWN_USER;
    }
  }

  private async syncDueRecords(): Promise<void> {
    await this.syncRecords(await listDueTimeoutRecords(this.ctx, this.ctx.config.GUILD_ID, new Date()));
  }

  private async syncAllRecords(): Promise<void> {
    await this.syncRecords(await listUnsettledTimeoutRecords(this.ctx, this.ctx.config.GUILD_ID));
  }

  private async syncRecords(records: TimeoutRecord[]): Promise<void> {
    const guild = this.ctx.client.guilds.cache.get(this.ctx.config.GUILD_ID);
    if (!guild) {
      return;
    }

    for (const { event_id: eventId, target_id: targetId } of records) {
      try {
        await this.runForTarget(targetId, async () => {
          // 待っている間に、変更通知で更新されていることがある。
          const record = await getTimeoutRecord(this.ctx, eventId);
          if (!record) {
            return;
          }
          const isChanged = record.status === "active" && await this.syncRecord(guild, record);
          if (!isChanged && record.needs_refresh) {
            await this.refreshMessages(record);
          }
        });
      } catch (err) {
        this.ctx.log.warn({ err, eventId }, "detecter: timeout record sync failed");
      }
    }
  }

  private async syncRecord(guild: Guild, record: TimeoutRecord): Promise<boolean> {
    let actualEnd: Date | null;
    try {
      actualEnd = await this.fetchTimeoutEnd(guild, record.target_id);
    } catch (err) {
      if (getDiscordErrorCode(err) !== UNKNOWN_MEMBER_ERROR_CODE) {
        throw err;
      }
      // 退出中は実際の状態が分からないため、元の期限まで続くものとして扱う。
      actualEnd = record.timeout_end;
    }

    const change = resolveTimeoutChange(record, actualEnd, new Date());
    if (!change) {
      return false;
    }
    await this.applyChange(record, change);
    return true;
  }

  private async applyChange(
    record: TimeoutRecord,
    change: TimeoutChange,
  ): Promise<void> {
    const updated = await updateTimeoutRecord(this.ctx, record.event_id, {
      ...change,
      needs_refresh: true,
    });
    if (updated) {
      await this.refreshMessages(updated);
    }
  }

  private async refreshLog(record: TimeoutRecord): Promise<void> {
    if (!record.log_channel_id || !record.log_message_id) {
      return;
    }
    const channel = await this.ctx.client.channels.fetch(record.log_channel_id);
    if (!channel?.isTextBased()) {
      return;
    }

    const isWaitingForReason = record.reason === null && this.isReasonPending(record.event_id);
    const card = buildPunishmentLogCard(viewFromTimeoutRecord(record), isWaitingForReason);
    const rows = isWaitingForReason ? [buildReasonButtonRow(record.event_id)] : [];
    await (channel as TextChannel).messages.edit(record.log_message_id, {
      ...componentCardsPayload([card], rows),
      allowedMentions: { parse: [] },
    });
  }

  private async refreshDm(record: TimeoutRecord): Promise<void> {
    if (!record.dm_message_id) {
      return;
    }
    const user = await this.ctx.client.users.fetch(record.target_id);
    const channel = await user.createDM();
    const payload = await this.buildDmPayload(
      record.guild_id,
      viewFromTimeoutRecord(record),
      record.appeal_context_id,
    );
    await channel.messages.edit(record.dm_message_id, payload);
  }

  // 本人への DM を作る。終了後、申し立て済み、受付期限切れのときは、押せないボタンを残さない。
  async buildDmPayload(guildId: string, view: PunishmentCardView, contextId: string | null) {
    const pendingAppeal = contextId ? getPendingAppealStartContext(contextId) : undefined;
    const canAppeal = view.status === "active" && Boolean(pendingAppeal && !pendingAppeal.buttonFired);
    const settings = await getGuildSettingsData(this.ctx.db, guildId);
    const guild = this.ctx.client.guilds.cache.get(guildId);

    const card = buildTargetPunishmentDmCard(view, {
      guildName: guild?.name ?? guildId,
      defaultReasonText: this.ctx.config.DETECTER_DEFAULT_REASON_TEXT,
      canAppeal,
      appealUrl: settings.appeal_instructions_url,
    });
    return componentCardsPayload([card], canAppeal && contextId ? buildAppealStartRows(contextId) : []);
  }
}
