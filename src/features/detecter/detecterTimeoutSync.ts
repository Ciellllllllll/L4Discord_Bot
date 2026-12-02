import type { Guild, GuildMember, TextChannel } from "discord.js";
import { componentCardsPayload } from "../../core/componentCard.js";
import type { CoreDeps } from "../../core/deps.js";
import type { DetecterTimeoutRecordsRow } from "../../core/db/types.js";
import { getDiscordErrorCode } from "../../core/discordErrors.js";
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
  listActiveTimeoutRecords,
  updateTimeoutRecord,
} from "./detecterTimeoutRecordRepo.js";

// 処罰の記録: 投稿済みのログと DM を、Discord 上の実際のタイムアウトに合わせて書き換える。

type TimeoutSyncDeps = Pick<CoreDeps, "config" | "log" | "client" | "db">;

type TimeoutChange = Pick<DetecterTimeoutRecordsRow, "status" | "timeout_end" | "ended_at">;

// 自然に終わったときは Discord から通知が来ないため、期限の来た記録をこの間隔で確認する。
const EXPIRED_CHECK_INTERVAL_MS = 30 * 1000;

// Discord API のエラー番号: 対象がサーバーにいない。
const UNKNOWN_MEMBER_ERROR_CODE = 10_007;

// 保存済みの記録と実際の終了日時を比べ、変わった内容を返す。変わっていなければ null を返す。
export function resolveTimeoutChange(
  record: Pick<DetecterTimeoutRecordsRow, "timeout_end">,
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
  private checkTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly ctx: TimeoutSyncDeps,
    private readonly isReasonPending: (eventId: string) => boolean,
  ) {}

  // 起動時にすべての継続中の記録を確認し、その後は期限の来たものを定期的に確認する。
  async start(): Promise<void> {
    this.checkTimer ??= setInterval(() => {
      // 定期確認の失敗は次の回でやり直すため、ログだけ残す。
      void this.syncRecords(new Date()).catch((err) => {
        this.ctx.log.warn({ err }, "detecter: timeout record check failed");
      });
    }, EXPIRED_CHECK_INTERVAL_MS);
    this.checkTimer.unref();
    await this.syncRecords();
  }

  stop(): void {
    if (this.checkTimer) {
      clearInterval(this.checkTimer);
      this.checkTimer = null;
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
    const record = await findActiveTimeoutRecord(this.ctx, guild.id, targetId);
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
  async refreshMessages(record: DetecterTimeoutRecordsRow): Promise<void> {
    await this.refreshLog(record).catch((err) => {
      this.ctx.log.warn({ err, eventId: record.event_id }, "detecter: timeout log update failed");
    });
    await this.refreshDm(record).catch((err) => {
      this.ctx.log.warn({ err, eventId: record.event_id }, "detecter: timeout DM update failed");
    });
  }

  private async syncRecords(endsBefore?: Date): Promise<void> {
    const guild = this.ctx.client.guilds.cache.get(this.ctx.config.GUILD_ID);
    if (!guild) {
      return;
    }

    const records = await listActiveTimeoutRecords(this.ctx, guild.id, endsBefore);
    for (const { event_id: eventId, target_id: targetId } of records) {
      try {
        await this.runForTarget(targetId, async () => {
          // 待っている間に、変更通知で更新されていることがある。
          const record = await getTimeoutRecord(this.ctx, eventId);
          if (record?.status === "active") {
            await this.syncRecord(guild, record);
          }
        });
      } catch (err) {
        this.ctx.log.warn({ err, eventId }, "detecter: timeout record sync failed");
      }
    }
  }

  private async syncRecord(guild: Guild, record: DetecterTimeoutRecordsRow): Promise<void> {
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
    if (change) {
      await this.applyChange(record, change);
    }
  }

  private async applyChange(
    record: DetecterTimeoutRecordsRow,
    change: TimeoutChange,
  ): Promise<void> {
    const updated = await updateTimeoutRecord(this.ctx, record.event_id, change);
    if (updated) {
      await this.refreshMessages(updated);
    }
  }

  private async refreshLog(record: DetecterTimeoutRecordsRow): Promise<void> {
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

  private async refreshDm(record: DetecterTimeoutRecordsRow): Promise<void> {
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
