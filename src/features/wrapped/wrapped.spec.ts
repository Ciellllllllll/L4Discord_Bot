import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ComponentType, MessageFlags, PermissionFlagsBits, type ButtonInteraction, type Guild, type Message } from "discord.js";
import type pino from "pino";
import type { PgQueryable } from "../../core/db/postgres.js";
import { handleWrappedButton } from "./wrappedHandlers.js";
import { analyzeDiscordMessage, getJstDateParts } from "./wrappedMessageAnalyzer.js";
import { WrappedSessionTracker } from "./wrappedSessionTracker.js";
import {
  computeDateStreaks,
  determineArchetype,
  formatBytesJa,
  formatDurationJa,
  formatEmojiKey,
  splitIntervalByJstYear,
} from "./wrappedStatsMath.js";
import {
  buildWrappedLauncherPanelPayload,
  buildWrappedPersonalReplyPayload,
  buildWrappedSharePayload,
} from "./wrappedUi.js";
import { WRAPPED_PAGE_COUNT, type WrappedPageIndex, type WrappedSummary } from "./wrappedTypes.js";

function createFakeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "1001",
    guildId: "9001",
    channelId: "8001",
    content: "こんばんは！ <@222222222222222222> https://youtube.com/watch?v=abc https://tenor.com/view/test <:kusa:123456789012345678> 😀 ポケモン対戦たのしい！",
    createdAt: new Date("2026-08-15T16:30:00.000Z"), // JST 2026-08-16 01:30 (深夜)
    author: { id: "u1", bot: false },
    attachments: new Map([
      ["a1", { name: "clip.mp4", size: 2_500_000, contentType: "video/mp4" }],
      ["a2", { name: "photo.png", size: 500_000, contentType: "image/png" }],
    ]),
    stickers: new Map([["s1", { id: "s1" }]]),
    mentions: {
      users: new Map([["u2", { id: "u2" }], ["u1", { id: "u1" }]]),
      roles: new Map([["r1", { id: "r1" }]]),
      everyone: false,
    },
    ...overrides,
  } as unknown as Message;
}

function createSampleSummary(): WrappedSummary {
  return {
    guildId: "9001",
    userId: "u1",
    displayName: "テストユーザー",
    avatarUrl: "https://example.com/avatar.png",
    year: 2026,
    totalMessages: 1234,
    totalVoiceSeconds: 7320,
    activeDays: 180,
    longestStreakDays: 21,
    longestSilenceDays: 5,
    serverRank: 2,
    totalActiveMembers: 40,
    topPercentile: 5,
    archetypeTitle: "L4のムードメーカー",
    archetypeReason: "圧倒的な発言量でサーバーの会話を牽引しました！",
    totalChars: 24680,
    avgChars: 20,
    maxChars: 420,
    totalWords: 3000,
    totalLines: 1500,
    editCount: 15,
    deleteCount: 8,
    pinCount: 2,
    attachmentCount: 45,
    attachmentBytes: 12_345_678,
    imageCount: 30,
    videoCount: 5,
    audioCount: 2,
    gifCount: 10,
    stickerCount: 4,
    urlCount: 60,
    lateNightMessages: 300,
    peakHourJst: 23,
    peakWeekdayJst: 6,
    topChannels: [{ key: "c1", label: "<#c1>", count: 500 }],
    topWords: [{ key: "valorant", label: "valorant", count: 40 }],
    topDomains: [{ key: "youtube.com", label: "youtube.com", count: 25 }],
    buzzMessage: {
      messageId: "m99",
      channelId: "c1",
      reactionCount: 18,
      snippet: "神回だった",
      createdAt: "2026-06-01T12:00:00.000Z",
    },
    voiceSessionCount: 12,
    longestVoiceSeconds: 3600,
    selfMuteSeconds: 600,
    selfDeafSeconds: 120,
    streamSeconds: 1800,
    cameraSeconds: 300,
    soloVoiceSeconds: 240,
    voiceMoveCount: 7,
    voiceDisconnectCount: 12,
    topVoiceChannels: [{ key: "vc1", label: "<#vc1>", count: 7320 }],
    topVoicePartners: [{ key: "u2", label: "<@u2>", count: 4000 }],
    reactionsGiven: 220,
    reactionsReceived: 310,
    reactionsRemoved: 5,
    fastestReactionSec: 2,
    repliesSent: 90,
    repliesReceived: 85,
    mentionsSent: 50,
    mentionsReceived: 45,
    topEmojis: [{ key: "unicode:😀", label: "😀", count: 55 }],
    topSocialPartners: [{ key: "u2", label: "<@u2>", count: 140 }],
    onlineSeconds: 50000,
    idleSeconds: 10000,
    dndSeconds: 5000,
    customStatusChanges: 6,
    topGames: [{ key: "Valorant", label: "Valorant", count: 18000 }],
    topSpotifyArtists: [{ key: "YOASOBI", label: "YOASOBI", count: 30 }],
    topSpotifyTracks: [{ key: "アイドル - YOASOBI", label: "アイドル - YOASOBI", count: 12 }],
    totalInteractions: 140,
    slashCommandCount: 65,
    buttonClickCount: 75,
    topCommands: [{ key: "q", label: "/q", count: 40 }],
    aiQueryCount: 40,
    senryuCount: 3,
    werewolfCount: 4,
    afkCount: 2,
    bokeruCount: 5,
    executionVoteCount: 1,
    typingStartedCount: 400,
    typingAbandonedCount: 42,
    nicknameChangeCount: 3,
    roleChangeCount: 5,
    threadCreatedCount: 4,
    pollVoteCount: 9,
    inviteCreatedCount: 2,
    timeoutCount: 0,
    hourlyMessages: Array.from({ length: 24 }, (_, hour) => hour * 10),
    monthlyMessages: Array.from({ length: 12 }, (_, month) => (month + 1) * 20),
    distinctMetricDimensions: 420,
    rawEventCount: 3500,
    legacyMessagesMerged: 200,
    legacyVoiceSecondsMerged: 1800,
  };
}

describe("wrappedMessageAnalyzer", () => {
  it("extracts JST date parts, late night flag, attachments, emojis, and domains", () => {
    const message = createFakeMessage();
    const analysis = analyzeDiscordMessage(message);

    assert.equal(analysis.yearJst, 2026);
    assert.equal(analysis.monthJst, 8);
    assert.equal(analysis.dateJst, "2026-08-16");
    assert.equal(analysis.hourJst, 1);
    assert.equal(analysis.isLateNight, true);
    assert.equal(analysis.urlCount, 2);
    assert.deepEqual(analysis.domains, ["youtube.com", "tenor.com"]);
    assert.equal(analysis.gifCount, 1);
    assert.equal(analysis.attachmentCount, 2);
    assert.equal(analysis.attachmentBytes, 3_000_000);
    assert.equal(analysis.videoCount, 1);
    assert.equal(analysis.imageCount, 1);
    assert.equal(analysis.stickerCount, 1);
    assert.equal(analysis.customEmojiCount, 1);
    assert.equal(analysis.unicodeEmojiCount, 1);
    assert.deepEqual(analysis.mentionedUserIds, ["222222222222222222"]);
    assert.equal(analysis.mentionRoleCount, 1);
    assert.ok(analysis.tokens.includes("ポケモン対戦"));
  });

  it("handles JST year boundary correctly", () => {
    const jst = getJstDateParts(new Date("2025-12-31T15:00:00.000Z"));
    assert.equal(jst.year, 2026);
    assert.equal(jst.dateJst, "2026-01-01");
    assert.equal(jst.hour, 0);
  });
});

describe("wrappedStatsMath", () => {
  it("computes streaks and silence gaps", () => {
    const result = computeDateStreaks([
      "2026-01-01",
      "2026-01-02",
      "2026-01-03",
      "2026-01-10",
      "2026-01-11",
    ]);
    assert.equal(result.activeDays, 5);
    assert.equal(result.longestStreakDays, 3);
    assert.equal(result.longestSilenceDays, 6);
  });

  it("formats durations, bytes, emojis, and archetype", () => {
    assert.equal(formatDurationJa(3665), "1時間1分");
    assert.equal(formatDurationJa(90), "1分30秒");
    assert.equal(formatBytesJa(1024 * 1024 * 2.5), "2.5 MB");
    assert.equal(formatEmojiKey("custom:123456:kusa"), "<:kusa:123456>");
    assert.equal(formatEmojiKey("unicode:🔥"), "🔥");

    const archetype = determineArchetype({
      totalMessages: 100,
      totalVoiceSeconds: 0,
      lateNightMessages: 60,
      reactionsGiven: 10,
      streamSeconds: 0,
      topGameSeconds: 0,
      aiQueryCount: 0,
      typingAbandonedCount: 0,
    });
    assert.equal(archetype.title, "真夜中の語り部");
  });

  it("splits intervals crossing JST New Year boundary accurately", () => {
    const start = new Date("2025-12-31T14:55:00.000Z"); // JST 2025-12-31 23:55:00
    const end = new Date("2025-12-31T15:10:00.000Z");   // JST 2026-01-01 00:10:00
    const slices = splitIntervalByJstYear(start, end);
    assert.equal(slices.length, 2);
    assert.equal(slices[0]?.year, 2025);
    assert.equal(slices[0]?.durationSec, 300);
    assert.equal(slices[1]?.year, 2026);
    assert.equal(slices[1]?.durationSec, 600);
  });
});

describe("wrappedUi (Components v2)", () => {
  it("builds launcher panel with required year title, description, and button", () => {
    const payload = buildWrappedLauncherPanelPayload(2026);
    assert.equal(payload.flags, MessageFlags.IsComponentsV2);
    assert.deepEqual(payload.embeds, []);
    const serialized = JSON.stringify(payload.components);
    assert.ok(serialized.includes("2026年まとめ"));
    assert.ok(serialized.includes("あなたのL4サーバーでの1年間のまとめ"));
    assert.ok(serialized.includes("まとめを見る"));
    assert.ok(serialized.includes("wrapped:open:2026"));
  });

  it("builds all 7 personal summary pages and public share card in Components v2", () => {
    const summary = createSampleSummary();
    for (let index = 0; index < WRAPPED_PAGE_COUNT; index += 1) {
      const payload = buildWrappedPersonalReplyPayload(summary, index as WrappedPageIndex);
      assert.equal(payload.flags, MessageFlags.IsComponentsV2);
      assert.equal(payload.components[0]?.type, ComponentType.Container);
      const serialized = JSON.stringify(payload.components);
      assert.ok(serialized.includes(`wrapped:page:2026:`));
      assert.ok(serialized.includes("wrapped:share:2026"));
      assert.ok(serialized.includes("wrapped:select:2026"));
    }

    const page6Serialized = JSON.stringify(buildWrappedPersonalReplyPayload(summary, 5).components);
    assert.ok(page6Serialized.includes("川柳：**3句**"));
    assert.ok(page6Serialized.includes("タイムアウト：**0回**"));

    const sharePayload = buildWrappedSharePayload(summary);
    assert.equal(sharePayload.flags, MessageFlags.IsComponentsV2);
    assert.ok(JSON.stringify(sharePayload.components).includes("テストユーザー さんの 2026年まとめ"));
  });
});

describe("WrappedSessionTracker.reconcileFromGuild", () => {
  it("closes old voice segments/co-presence and re-seeds moved and newly joined members", async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const fakePool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    } as unknown as PgQueryable;
    const fakeLog = { warn: () => undefined } as unknown as pino.Logger;
    const tracker = new WrappedSessionTracker(fakePool, "g1", fakeLog);

    const makeGuild = (voiceRows: Array<{ id: string; channelId: string }>) => ({
      voiceStates: {
        cache: new Map(voiceRows.map((row) => [row.id, {
          id: row.id,
          channelId: row.channelId,
          member: { user: { bot: false } },
          selfMute: false,
          selfDeaf: false,
          serverMute: false,
          serverDeaf: false,
          selfVideo: false,
          streaming: false,
          suppress: false,
        }])),
      },
      presences: { cache: new Map() },
    }) as unknown as Guild;

    const t0 = new Date("2026-05-01T10:00:00.000Z");
    const t1 = new Date("2026-05-01T10:10:00.000Z");
    const t2 = new Date("2026-05-01T10:20:00.000Z");

    // 初期状態: u1 と u2 が chA に同席
    tracker.seedFromGuild(makeGuild([{ id: "u1", channelId: "chA" }, { id: "u2", channelId: "chA" }]), t0);

    // 再接続後: u1 は chB へ移動、u3 が chA に参加
    await tracker.reconcileFromGuild(
      makeGuild([
        { id: "u1", channelId: "chB" },
        { id: "u2", channelId: "chA" },
        { id: "u3", channelId: "chA" },
      ]),
      t1,
    );

    assert.ok(queries.some((q) => q.sql.includes("INSERT INTO wrapped_voice_segments")));
    assert.ok(queries.some((q) => q.sql.includes("INSERT INTO wrapped_voice_co_presence") && q.params.includes("u1") && q.params.includes("u2")));

    // フラッシュすると再構築された u1(chB, solo) と u2/u3(chA 同席) が保存される
    queries.length = 0;
    await tracker.flushAllOpenSessions(t2);
    assert.ok(queries.some((q) => q.sql.includes("INSERT INTO wrapped_voice_segments") && q.params.includes("chB") && q.params.includes("solo")));
    assert.ok(queries.some((q) => q.sql.includes("INSERT INTO wrapped_voice_co_presence") && q.params.includes("u2") && q.params.includes("u3")));
  });
});

describe("handleWrappedButton share guards", () => {
  it("blocks share when member lacks SendMessages permission", async () => {
    const replies: unknown[] = [];
    const interaction = {
      customId: "wrapped:share:2026",
      guildId: "g1",
      user: { id: "u-perm", displayName: "NoPerm", displayAvatarURL: () => "" },
      member: { displayName: "NoPerm" },
      channel: { isThread: () => false, send: async () => undefined },
      memberPermissions: { has: (perm: bigint) => perm !== PermissionFlagsBits.SendMessages },
      reply: async (payload: unknown) => {
        replies.push(payload);
      },
    } as unknown as ButtonInteraction;

    const fakeDeps = { config: { GUILD_ID: "g1" } } as unknown as Parameters<typeof handleWrappedButton>[1];
    const handled = await handleWrappedButton(interaction, fakeDeps);
    assert.equal(handled, true);
    assert.equal(replies.length, 1);
    assert.ok(JSON.stringify(replies[0]).includes("送信権限がない"));
  });
});
