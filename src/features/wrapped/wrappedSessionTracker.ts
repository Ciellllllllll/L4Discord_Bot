import { randomUUID } from "node:crypto";
import type { Guild, Presence, VoiceState } from "discord.js";
import type pino from "pino";
import { getJstDateParts } from "./wrappedMessageAnalyzer.js";
import { WrappedPresenceTracker } from "./wrappedPresenceTracker.js";
import {
  incrementWrappedMetricCounters,
  insertWrappedRawEvent,
} from "./wrappedRepository.js";
import {
  insertWrappedVoiceCoPresenceBatch,
  insertWrappedVoiceSegmentsBatch,
  type VoiceCoPresenceInsert,
  type VoiceSegmentInsert,
} from "./wrappedSessionRepository.js";
import { splitIntervalByJstYear } from "./wrappedStatsMath.js";
import { runWrappedTransaction, type WrappedPgPool } from "./wrappedTransaction.js";
import type { MetricCounterDelta } from "./wrappedTypes.js";

type VoiceSegmentFlag =
  | "join"
  | "self_mute"
  | "self_deaf"
  | "server_mute"
  | "server_deaf"
  | "self_video"
  | "streaming"
  | "suppress"
  | "solo";

type ActiveFlagSpan = {
  sessionId: string;
  startedAt: Date;
};

type ActiveVoiceMember = {
  channelId: string;
  flags: Map<VoiceSegmentFlag, ActiveFlagSpan>;
};

type ActiveCoPresenceSpan = {
  sessionId: string;
  channelId: string;
  startedAt: Date;
};

function pairKey(userA: string, userB: string): string {
  return userA < userB ? `${userA}:${userB}` : `${userB}:${userA}`;
}

// VC状態・同席ペアを同期更新＋UPSERT保存で追跡し、Presence/Typing トラッカーと統合管理する。
export class WrappedSessionTracker {
  private readonly voiceMembers = new Map<string, ActiveVoiceMember>();
  private readonly coPresenceStarts = new Map<string, ActiveCoPresenceSpan>();
  private readonly presenceTracker: WrappedPresenceTracker;

  constructor(
    private readonly pool: WrappedPgPool,
    private readonly guildId: string,
    log: pino.Logger,
  ) {
    this.presenceTracker = new WrappedPresenceTracker(pool, guildId, log);
  }

  private pushVoiceSlices(
    target: VoiceSegmentInsert[],
    userId: string,
    channelId: string,
    segmentType: VoiceSegmentFlag,
    span: ActiveFlagSpan,
    endedAt: Date,
  ): void {
    for (const slice of splitIntervalByJstYear(span.startedAt, endedAt)) {
      target.push({
        guildId: this.guildId,
        year: slice.year,
        userId,
        channelId,
        segmentType,
        startedAt: slice.startedAt,
        endedAt: slice.endedAt,
        durationSec: slice.durationSec,
        sessionKey: `${span.sessionId}:${slice.year}`,
      });
    }
  }

  private pushCoPresenceSlices(
    target: VoiceCoPresenceInsert[],
    userA: string,
    userB: string,
    entry: ActiveCoPresenceSpan,
    endedAt: Date,
  ): void {
    for (const slice of splitIntervalByJstYear(entry.startedAt, endedAt)) {
      target.push({
        guildId: this.guildId,
        year: slice.year,
        userA,
        userB,
        channelId: entry.channelId,
        startedAt: slice.startedAt,
        endedAt: slice.endedAt,
        durationSec: slice.durationSec,
        sessionKey: `${entry.sessionId}:${slice.year}`,
      });
    }
  }

  private computeVoiceFlags(state: VoiceState, isSolo: boolean): Set<VoiceSegmentFlag> {
    const flags = new Set<VoiceSegmentFlag>();
    if (!state.channelId) {
      return flags;
    }
    flags.add("join");
    if (state.selfMute) {
      flags.add("self_mute");
    }
    if (state.selfDeaf) {
      flags.add("self_deaf");
    }
    if (state.serverMute) {
      flags.add("server_mute");
    }
    if (state.serverDeaf) {
      flags.add("server_deaf");
    }
    if (state.selfVideo) {
      flags.add("self_video");
    }
    if (state.streaming) {
      flags.add("streaming");
    }
    if (state.suppress) {
      flags.add("suppress");
    }
    if (isSolo) {
      flags.add("solo");
    }
    return flags;
  }

  private getUsersInChannel(channelId: string): string[] {
    const users: string[] = [];
    for (const [userId, state] of this.voiceMembers.entries()) {
      if (state.channelId === channelId) {
        users.push(userId);
      }
    }
    return users;
  }

  private closeAllVoiceFlagsSync(
    userId: string,
    active: ActiveVoiceMember,
    endedAt: Date,
    target: VoiceSegmentInsert[],
  ): void {
    for (const [flag, span] of active.flags.entries()) {
      this.pushVoiceSlices(target, userId, active.channelId, flag, span, endedAt);
    }
    active.flags.clear();
  }

  private closeCoPresenceForUserSync(
    userId: string,
    endedAt: Date,
    target: VoiceCoPresenceInsert[],
  ): void {
    for (const [key, entry] of [...this.coPresenceStarts.entries()]) {
      const [userA, userB] = key.split(":");
      if (userA !== userId && userB !== userId) {
        continue;
      }
      this.coPresenceStarts.delete(key);
      if (userA && userB) {
        this.pushCoPresenceSlices(target, userA, userB, entry, endedAt);
      }
    }
  }

  private seedVoiceFromGuildSync(guild: Guild, now: Date): void {
    const channelMembers = new Map<string, string[]>();

    for (const voiceState of guild.voiceStates.cache.values()) {
      if (!voiceState.channelId || voiceState.member?.user.bot) {
        continue;
      }
      const list = channelMembers.get(voiceState.channelId) ?? [];
      list.push(voiceState.id);
      channelMembers.set(voiceState.channelId, list);
    }

    for (const voiceState of guild.voiceStates.cache.values()) {
      if (!voiceState.channelId || voiceState.member?.user.bot) {
        continue;
      }
      const peers = channelMembers.get(voiceState.channelId) ?? [];
      const flagMap = new Map<VoiceSegmentFlag, ActiveFlagSpan>();
      for (const flag of this.computeVoiceFlags(voiceState, peers.length === 1)) {
        flagMap.set(flag, { sessionId: randomUUID(), startedAt: now });
      }
      this.voiceMembers.set(voiceState.id, { channelId: voiceState.channelId, flags: flagMap });
    }

    for (const [channelId, users] of channelMembers.entries()) {
      for (let i = 0; i < users.length; i += 1) {
        for (let j = i + 1; j < users.length; j += 1) {
          this.coPresenceStarts.set(pairKey(users[i]!, users[j]!), {
            sessionId: randomUUID(),
            channelId,
            startedAt: now,
          });
        }
      }
    }
  }

  seedFromGuild(guild: Guild, now = new Date()): void {
    this.seedVoiceFromGuildSync(guild, now);
    this.presenceTracker.seedFromGuild(guild, now);
  }

  async reconcileFromGuild(guild: Guild, closeAt = new Date(), seedAt = closeAt): Promise<void> {
    const segments: VoiceSegmentInsert[] = [];
    const coPresences: VoiceCoPresenceInsert[] = [];

    for (const [userId, active] of [...this.voiceMembers.entries()]) {
      this.voiceMembers.delete(userId);
      this.closeAllVoiceFlagsSync(userId, active, closeAt, segments);
      this.closeCoPresenceForUserSync(userId, closeAt, coPresences);
    }
    this.coPresenceStarts.clear();
    this.seedVoiceFromGuildSync(guild, seedAt);

    await runWrappedTransaction(this.pool, async (client) => {
      await insertWrappedVoiceSegmentsBatch(client, segments);
      await insertWrappedVoiceCoPresenceBatch(client, coPresences);
      await this.presenceTracker.reconcileFromGuild(guild, closeAt, seedAt, client);
    });
  }

  async handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState, now = new Date()): Promise<void> {
    const userId = newState.id || oldState.id;
    const isBot = newState.member?.user.bot ?? oldState.member?.user.bot ?? false;
    if (!userId || isBot) {
      return;
    }

    const oldChannelId = oldState.channelId ?? this.voiceMembers.get(userId)?.channelId ?? null;
    const newChannelId = newState.channelId ?? null;
    const jst = getJstDateParts(now);
    const segments: VoiceSegmentInsert[] = [];
    const coPresences: VoiceCoPresenceInsert[] = [];
    const counters: MetricCounterDelta[] = [];

    const active = this.voiceMembers.get(userId);
    if (active && active.channelId !== newChannelId) {
      this.voiceMembers.delete(userId);
      this.closeAllVoiceFlagsSync(userId, active, now, segments);
      this.closeCoPresenceForUserSync(userId, now, coPresences);

      if (oldChannelId && newChannelId) {
        counters.push({ guildId: this.guildId, year: jst.year, userId, metricKey: "vc:move", dimensionKey: newChannelId });
      } else if (oldChannelId && !newChannelId) {
        counters.push({ guildId: this.guildId, year: jst.year, userId, metricKey: "vc:leave", dimensionKey: oldChannelId });
      }
    }

    if (newChannelId) {
      const existing = this.voiceMembers.get(userId);
      const peersBefore = this.getUsersInChannel(newChannelId).filter((id) => id !== userId);
      const nextFlags = this.computeVoiceFlags(newState, peersBefore.length === 0);

      if (!existing) {
        const flagMap = new Map<VoiceSegmentFlag, ActiveFlagSpan>();
        for (const flag of nextFlags) {
          flagMap.set(flag, { sessionId: randomUUID(), startedAt: now });
        }
        this.voiceMembers.set(userId, { channelId: newChannelId, flags: flagMap });
        counters.push({ guildId: this.guildId, year: jst.year, userId, metricKey: "vc:join", dimensionKey: newChannelId });
        counters.push({ guildId: this.guildId, year: jst.year, userId, metricKey: "vc:hour", dimensionKey: String(jst.hour) });

        for (const peerId of peersBefore) {
          this.coPresenceStarts.set(pairKey(userId, peerId), {
            sessionId: randomUUID(),
            channelId: newChannelId,
            startedAt: now,
          });
          const peerActive = this.voiceMembers.get(peerId);
          const soloSpan = peerActive?.flags.get("solo");
          if (peerActive && soloSpan) {
            peerActive.flags.delete("solo");
            this.pushVoiceSlices(segments, peerId, peerActive.channelId, "solo", soloSpan, now);
          }
        }
      } else {
        for (const [flag, span] of [...existing.flags.entries()]) {
          if (!nextFlags.has(flag)) {
            existing.flags.delete(flag);
            this.pushVoiceSlices(segments, userId, existing.channelId, flag, span, now);
          }
        }
        for (const flag of nextFlags) {
          if (!existing.flags.has(flag)) {
            existing.flags.set(flag, { sessionId: randomUUID(), startedAt: now });
          }
        }
      }
    }

    if (oldChannelId && oldChannelId !== newChannelId) {
      const remaining = this.getUsersInChannel(oldChannelId);
      if (remaining.length === 1) {
        const loneUser = this.voiceMembers.get(remaining[0]!);
        if (loneUser && !loneUser.flags.has("solo")) {
          loneUser.flags.set("solo", { sessionId: randomUUID(), startedAt: now });
        }
      }
    }

    await runWrappedTransaction(this.pool, async (client) => {
      await insertWrappedVoiceSegmentsBatch(client, segments);
      await insertWrappedVoiceCoPresenceBatch(client, coPresences);
      await incrementWrappedMetricCounters(client, counters);
      await insertWrappedRawEvent(client, {
        guildId: this.guildId,
        year: jst.year,
        eventType: "voice_state_update",
        userId,
        channelId: newChannelId ?? oldChannelId,
        occurredAt: now,
        payload: {
          oldChannelId,
          newChannelId,
          selfMute: Boolean(newState.selfMute),
          selfDeaf: Boolean(newState.selfDeaf),
          selfVideo: Boolean(newState.selfVideo),
          streaming: Boolean(newState.streaming),
        },
      });
    });
  }

  async handleMemberRemove(userId: string, now = new Date()): Promise<void> {
    const segments: VoiceSegmentInsert[] = [];
    const coPresences: VoiceCoPresenceInsert[] = [];
    const active = this.voiceMembers.get(userId);
    if (active) {
      const oldChannelId = active.channelId;
      this.voiceMembers.delete(userId);
      this.closeAllVoiceFlagsSync(userId, active, now, segments);
      this.closeCoPresenceForUserSync(userId, now, coPresences);

      const remaining = this.getUsersInChannel(oldChannelId);
      if (remaining.length === 1) {
        const loneUser = this.voiceMembers.get(remaining[0]!);
        if (loneUser && !loneUser.flags.has("solo")) {
          loneUser.flags.set("solo", { sessionId: randomUUID(), startedAt: now });
        }
      }
    }

    await runWrappedTransaction(this.pool, async (client) => {
      await insertWrappedVoiceSegmentsBatch(client, segments);
      await insertWrappedVoiceCoPresenceBatch(client, coPresences);
      await this.presenceTracker.handleMemberRemove(userId, now, client);
    });
  }

  handlePresenceUpdate(newPresence: Presence, now = new Date()): Promise<void> {
    return this.presenceTracker.handlePresenceUpdate(newPresence, now);
  }

  handleTypingStart(userId: string, channelId: string, now = new Date()): void {
    this.presenceTracker.handleTypingStart(userId, channelId, now);
  }

  clearTypingForMessage(userId: string, channelId: string): void {
    this.presenceTracker.clearTypingForMessage(userId, channelId);
  }

  // 定期チェックポイント：同一 session_key の行を UPSERT 更新するため行が増えず、合計時間も正確。
  async checkpointOpenSessions(now = new Date()): Promise<void> {
    const segments: VoiceSegmentInsert[] = [];
    const coPresences: VoiceCoPresenceInsert[] = [];

    for (const [userId, active] of this.voiceMembers.entries()) {
      for (const [flag, span] of active.flags.entries()) {
        this.pushVoiceSlices(segments, userId, active.channelId, flag, span, now);
      }
    }
    for (const [key, entry] of this.coPresenceStarts.entries()) {
      const [userA, userB] = key.split(":");
      if (userA && userB) {
        this.pushCoPresenceSlices(coPresences, userA, userB, entry, now);
      }
    }

    await runWrappedTransaction(this.pool, async (client) => {
      await insertWrappedVoiceSegmentsBatch(client, segments);
      await insertWrappedVoiceCoPresenceBatch(client, coPresences);
      await this.presenceTracker.checkpointOpenSessions(now, client);
    });
  }

  async flushAllOpenSessions(now = new Date()): Promise<void> {
    const segments: VoiceSegmentInsert[] = [];
    const coPresences: VoiceCoPresenceInsert[] = [];
    for (const [userId, active] of [...this.voiceMembers.entries()]) {
      this.voiceMembers.delete(userId);
      this.closeAllVoiceFlagsSync(userId, active, now, segments);
      this.closeCoPresenceForUserSync(userId, now, coPresences);
    }

    await runWrappedTransaction(this.pool, async (client) => {
      await insertWrappedVoiceSegmentsBatch(client, segments);
      await insertWrappedVoiceCoPresenceBatch(client, coPresences);
      await this.presenceTracker.flushAllOpenSessions(now, client);
    });
  }
}
