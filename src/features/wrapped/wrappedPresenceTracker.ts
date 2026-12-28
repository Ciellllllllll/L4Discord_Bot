import { randomUUID } from "node:crypto";
import { ActivityType, type Guild, type Presence } from "discord.js";
import type pino from "pino";
import type { PgQueryable } from "../../core/db/postgres.js";
import { getJstDateParts } from "./wrappedMessageAnalyzer.js";
import { incrementWrappedMetricCounters } from "./wrappedRepository.js";
import {
  insertWrappedPresenceSessionsBatch,
  type PresenceSessionInsert,
} from "./wrappedSessionRepository.js";
import { splitIntervalByJstYear } from "./wrappedStatsMath.js";
import { runWrappedTransaction, type WrappedPgPool } from "./wrappedTransaction.js";
import type { MetricCounterDelta } from "./wrappedTypes.js";

const TYPING_ABANDON_WINDOW_MS = 15_000;

type ActiveActivityRecord = {
  sessionId: string;
  sessionKind: string;
  name: string;
  details: string;
  stateText: string;
  extra: Record<string, unknown>;
  startedAt: Date;
};

type ActivePresenceRecord = {
  status: string;
  statusSessionId: string;
  statusStartedAt: Date;
  activities: Map<string, ActiveActivityRecord>;
  customStatusText: string;
};

type ActiveTypingTimer = {
  channelId: string;
  startedAt: Date;
  timer: ReturnType<typeof setTimeout>;
};

function isTrackedStatus(status: string): boolean {
  return status !== "offline";
}

function extractPresenceActivities(presence: Presence, now: Date): Map<string, ActiveActivityRecord> {
  const result = new Map<string, ActiveActivityRecord>();

  for (const activity of presence.activities) {
    if (activity.type === ActivityType.Custom) {
      continue;
    }
    const isSpotify = activity.name === "Spotify" && activity.type === ActivityType.Listening;
    const sessionKind = isSpotify ? "spotify" : `activity_${activity.type}`;
    const details = activity.details ?? "";
    const stateText = activity.state ?? "";
    const key = isSpotify
      ? `spotify:${details}:${stateText}`
      : `${sessionKind}:${activity.name}`;

    result.set(key, {
      sessionId: randomUUID(),
      sessionKind,
      name: activity.name,
      details,
      stateText,
      extra: {
        type: activity.type,
        applicationId: activity.applicationId ?? null,
        assetsLargeText: activity.assets?.largeText ?? null,
      },
      startedAt: now,
    });
  }
  return result;
}

function extractCustomStatus(presence: Presence): string {
  const custom = presence.activities.find((activity) => activity.type === ActivityType.Custom);
  if (!custom) {
    return "";
  }
  return `${custom.emoji?.name ?? ""}:${custom.state ?? ""}`.trim();
}

// Presence（オンライン状態・ゲーム・Spotify・カスタムステータス）と入力中セッションを追跡する。
export class WrappedPresenceTracker {
  private readonly presences = new Map<string, ActivePresenceRecord>();
  private readonly typingTimers = new Map<string, ActiveTypingTimer>();

  constructor(
    private readonly pool: WrappedPgPool,
    private readonly guildId: string,
    private readonly log: pino.Logger,
  ) {}

  private pushSessionSlices(
    target: PresenceSessionInsert[],
    userId: string,
    sessionId: string,
    sessionKind: string,
    statusOrName: string,
    startedAt: Date,
    endedAt: Date,
    extra: { details?: string; stateText?: string; meta?: Record<string, unknown> } = {},
  ): void {
    if (sessionKind === "status" && !isTrackedStatus(statusOrName)) {
      return;
    }
    for (const slice of splitIntervalByJstYear(startedAt, endedAt)) {
      target.push({
        guildId: this.guildId,
        year: slice.year,
        userId,
        sessionKind,
        statusOrName,
        details: extra.details,
        stateText: extra.stateText,
        extra: extra.meta,
        startedAt: slice.startedAt,
        endedAt: slice.endedAt,
        durationSec: slice.durationSec,
        sessionKey: `${sessionId}:${slice.year}`,
      });
    }
  }

  seedFromGuild(guild: Guild, now = new Date()): void {
    for (const presence of guild.presences.cache.values()) {
      if (!presence.userId || presence.user?.bot) {
        continue;
      }
      const activities = extractPresenceActivities(presence, now);
      if (!isTrackedStatus(presence.status) && activities.size === 0) {
        continue;
      }
      this.presences.set(presence.userId, {
        status: presence.status,
        statusSessionId: randomUUID(),
        statusStartedAt: now,
        activities,
        customStatusText: extractCustomStatus(presence),
      });
    }
  }

  // 再接続時に開いている記録を closeAt で閉じ、最新キャッシュから seedAt 開始で再構築する。
  async reconcileFromGuild(
    guild: Guild,
    closeAt = new Date(),
    seedAt = closeAt,
    queryable: PgQueryable = this.pool,
  ): Promise<void> {
    const sessionsToSave: PresenceSessionInsert[] = [];

    for (const [userId, prev] of [...this.presences.entries()]) {
      this.presences.delete(userId);
      this.collectClosedUserSessions(userId, prev, closeAt, sessionsToSave);
    }

    this.seedFromGuild(guild, seedAt);
    await insertWrappedPresenceSessionsBatch(queryable, sessionsToSave);
  }

  private applyPresenceUpdateSync(
    newPresence: Presence,
    now: Date,
  ): { sessions: PresenceSessionInsert[]; counters: MetricCounterDelta[] } {
    const userId = newPresence.userId;
    const sessions: PresenceSessionInsert[] = [];
    const counters: MetricCounterDelta[] = [];
    if (!userId || newPresence.user?.bot) {
      return { sessions, counters };
    }

    const jst = getJstDateParts(now);
    const nextStatus = newPresence.status;
    const nextActivities = extractPresenceActivities(newPresence, now);
    const nextCustomStatus = extractCustomStatus(newPresence);
    const prev = this.presences.get(userId);

    if (!prev) {
      if (isTrackedStatus(nextStatus) || nextActivities.size > 0) {
        this.presences.set(userId, {
          status: nextStatus,
          statusSessionId: randomUUID(),
          statusStartedAt: now,
          activities: nextActivities,
          customStatusText: nextCustomStatus,
        });
      }
      return { sessions, counters };
    }

    if (prev.status !== nextStatus) {
      this.pushSessionSlices(sessions, userId, prev.statusSessionId, "status", prev.status, prev.statusStartedAt, now);
      prev.status = nextStatus;
      prev.statusSessionId = randomUUID();
      prev.statusStartedAt = now;
    }

    for (const [key, oldActivity] of [...prev.activities.entries()]) {
      if (nextActivities.has(key)) {
        continue;
      }
      prev.activities.delete(key);
      this.pushSessionSlices(
        sessions,
        userId,
        oldActivity.sessionId,
        oldActivity.sessionKind,
        oldActivity.name,
        oldActivity.startedAt,
        now,
        { details: oldActivity.details, stateText: oldActivity.stateText, meta: oldActivity.extra },
      );
    }

    for (const [key, nextActivity] of nextActivities.entries()) {
      if (prev.activities.has(key)) {
        continue;
      }
      prev.activities.set(key, nextActivity);
      if (nextActivity.sessionKind === "spotify") {
        counters.push({
          guildId: this.guildId,
          year: jst.year,
          userId,
          metricKey: "presence:spotify_track",
          dimensionKey: `${nextActivity.details} - ${nextActivity.stateText}`,
        });
        if (nextActivity.stateText) {
          counters.push({
            guildId: this.guildId,
            year: jst.year,
            userId,
            metricKey: "presence:spotify_artist",
            dimensionKey: nextActivity.stateText,
          });
        }
      } else {
        counters.push({
          guildId: this.guildId,
          year: jst.year,
          userId,
          metricKey: "presence:game_start",
          dimensionKey: nextActivity.name,
        });
      }
    }

    if (prev.customStatusText !== nextCustomStatus) {
      prev.customStatusText = nextCustomStatus;
      if (nextCustomStatus.length > 0) {
        counters.push({
          guildId: this.guildId,
          year: jst.year,
          userId,
          metricKey: "presence:custom_status_change",
          dimensionKey: "total",
        });
      }
    }

    // オフラインかつアクティビティなしになったユーザーはメモリから除去する。
    if (!isTrackedStatus(prev.status) && prev.activities.size === 0) {
      this.presences.delete(userId);
    }

    return { sessions, counters };
  }

  async handlePresenceUpdate(newPresence: Presence, now = new Date()): Promise<void> {
    const { sessions, counters } = this.applyPresenceUpdateSync(newPresence, now);
    if (sessions.length === 0 && counters.length === 0) {
      return;
    }
    // セッションだけ保存されてカウンターが欠けないよう、2つの書き込みを1つにまとめる。
    await runWrappedTransaction(this.pool, async (client) => {
      await insertWrappedPresenceSessionsBatch(client, sessions);
      await incrementWrappedMetricCounters(client, counters);
    });
  }

  private collectClosedUserSessions(
    userId: string,
    prev: ActivePresenceRecord,
    endedAt: Date,
    target: PresenceSessionInsert[],
  ): void {
    this.pushSessionSlices(target, userId, prev.statusSessionId, "status", prev.status, prev.statusStartedAt, endedAt);
    for (const activity of prev.activities.values()) {
      this.pushSessionSlices(
        target,
        userId,
        activity.sessionId,
        activity.sessionKind,
        activity.name,
        activity.startedAt,
        endedAt,
        { details: activity.details, stateText: activity.stateText, meta: activity.extra },
      );
    }
  }

  async handleMemberRemove(userId: string, now = new Date(), queryable: PgQueryable = this.pool): Promise<void> {
    const prev = this.presences.get(userId);
    if (!prev) {
      return;
    }
    this.presences.delete(userId);
    const sessions: PresenceSessionInsert[] = [];
    this.collectClosedUserSessions(userId, prev, now, sessions);
    await insertWrappedPresenceSessionsBatch(queryable, sessions);
  }

  handleTypingStart(userId: string, channelId: string, now = new Date()): void {
    const jst = getJstDateParts(now);
    const key = `${userId}:${channelId}`;
    const existing = this.typingTimers.get(key);
    if (existing) {
      clearTimeout(existing.timer);
    } else {
      void incrementWrappedMetricCounters(this.pool, [{
        guildId: this.guildId,
        year: jst.year,
        userId,
        metricKey: "typing:started",
        dimensionKey: channelId,
      }]).catch((err) => {
        this.log.warn({ err, userId }, "wrapped typing started counter failed");
      });
    }

    const timer = setTimeout(() => {
      this.typingTimers.delete(key);
      void incrementWrappedMetricCounters(this.pool, [{
        guildId: this.guildId,
        year: jst.year,
        userId,
        metricKey: "typing:abandoned",
        dimensionKey: channelId,
      }]).catch((err) => {
        this.log.warn({ err, userId }, "wrapped typing abandoned counter failed");
      });
    }, TYPING_ABANDON_WINDOW_MS);
    timer.unref();
    this.typingTimers.set(key, { channelId, startedAt: now, timer });
  }

  clearTypingForMessage(userId: string, channelId: string): void {
    const key = `${userId}:${channelId}`;
    const existing = this.typingTimers.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      this.typingTimers.delete(key);
    }
  }

  // 定期チェックポイント：同一 session_key の行を UPSERT 更新するため行が増えず、失敗しても開始時刻が失われない。
  async checkpointOpenSessions(now = new Date(), queryable: PgQueryable = this.pool): Promise<void> {
    const sessions: PresenceSessionInsert[] = [];
    for (const [userId, prev] of this.presences.entries()) {
      this.collectClosedUserSessions(userId, prev, now, sessions);
    }
    await insertWrappedPresenceSessionsBatch(queryable, sessions);
  }

  async flushAllOpenSessions(now = new Date(), queryable: PgQueryable = this.pool): Promise<void> {
    for (const activeTyping of this.typingTimers.values()) {
      clearTimeout(activeTyping.timer);
    }
    this.typingTimers.clear();

    const sessions: PresenceSessionInsert[] = [];
    for (const [userId, prev] of [...this.presences.entries()]) {
      this.presences.delete(userId);
      this.collectClosedUserSessions(userId, prev, now, sessions);
    }
    await insertWrappedPresenceSessionsBatch(queryable, sessions);
  }
}
