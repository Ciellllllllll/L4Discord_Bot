import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ComponentType, MessageFlags, PermissionFlagsBits, type ButtonInteraction, type Guild, type Message } from "discord.js";
import type pino from "pino";
import type { PgQueryable } from "../../core/db/postgres.js";
import { determineArchetype, type ArchetypeMetricValues } from "./wrappedArchetype.js";
import { handleWrappedButton } from "./wrappedHandlers.js";
import type { WrappedLegacyQueries } from "./wrappedLegacyMerge.js";
import { analyzeDiscordMessage, getJstDateParts } from "./wrappedMessageAnalyzer.js";
import { splitTitle, toDrawableText } from "./wrappedShareCanvas.js";
import { WRAPPED_SHARE_DESIGNS } from "./wrappedShareDesigns.js";
import { pickWrappedShareDesign, renderWrappedShareImage } from "./wrappedShareImage.js";
import { buildWrappedShareMessage } from "./wrappedShareMessage.js";
import { WrappedSessionTracker } from "./wrappedSessionTracker.js";
import type { WrappedPgPool } from "./wrappedTransaction.js";
import {
  computeDateStreaks,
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
    dailyMessages: new Map([["2026-01-01", 3], ["2026-08-16", 40]]),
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

  it("formats durations, bytes, and emojis", () => {
    assert.equal(formatDurationJa(3665), "1時間1分");
    assert.equal(formatDurationJa(90), "1分30秒");
    assert.equal(formatBytesJa(1024 * 1024 * 2.5), "2.5 MB");
    assert.equal(formatEmojiKey("custom:123456:kusa"), "<:kusa:123456>");
    assert.equal(formatEmojiKey("unicode:🔥"), "🔥");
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
    assert.ok(page6Serialized.includes("川柳 **3句**"));
    assert.ok(!page6Serialized.includes("タイムアウト"));

    const sharePayload = buildWrappedSharePayload(summary);
    assert.equal(sharePayload.flags, MessageFlags.IsComponentsV2);
    assert.ok(JSON.stringify(sharePayload.components).includes("テストユーザー さんの 2026年まとめ"));
    assert.ok(JSON.stringify(sharePayload.components).includes("一番絡んだ相手：<@u2>"));
  });

  it("hides low ranks and peaks based on too few messages", () => {
    const summary = { ...createSampleSummary(), totalMessages: 99, serverRank: 40, topPercentile: 100 };
    const overview = JSON.stringify(buildWrappedPersonalReplyPayload(summary, 0).components);
    const chat = JSON.stringify(buildWrappedPersonalReplyPayload(summary, 1).components);
    assert.ok(!overview.includes("サーバー内順位"));
    assert.ok(!chat.includes("最も活発"));

    const boundary = { ...summary, totalMessages: 100, topPercentile: 50 };
    const shownOverview = JSON.stringify(buildWrappedPersonalReplyPayload(boundary, 0).components);
    const shownChat = JSON.stringify(buildWrappedPersonalReplyPayload(boundary, 1).components);
    assert.ok(shownOverview.includes("上位 50%"));
    assert.ok(shownChat.includes("最も活発"));
  });

  it("shows a message instead of zeros when a page has no records", () => {
    // 数値を 0、一覧を空、null 許容の項目を null にした「記録なし」のまとめを作る
    const sample = createSampleSummary();
    const emptySummary = Object.fromEntries(
      Object.entries(sample).map(([key, value]) => {
        if (key === "year" || typeof value === "string") {
          return [key, value];
        }
        if (key === "hourlyMessages" || key === "monthlyMessages") {
          return [key, (value as number[]).map(() => 0)];
        }
        if (Array.isArray(value)) {
          return [key, []];
        }
        return [key, typeof value === "number" ? 0 : null];
      }),
    ) as unknown as WrappedSummary;
    emptySummary.serverRank = null;
    emptySummary.topPercentile = null;
    emptySummary.fastestReactionSec = null;

    for (let index = 1; index < WRAPPED_PAGE_COUNT; index += 1) {
      const serialized = JSON.stringify(
        buildWrappedPersonalReplyPayload(emptySummary, index as WrappedPageIndex).components,
      );
      assert.ok(serialized.includes("表示できる記録はまだありません"), `page ${index}`);
    }
    const overview = JSON.stringify(buildWrappedPersonalReplyPayload(emptySummary, 0).components);
    assert.ok(overview.includes("あなたのタイプ"));
    assert.ok(!JSON.stringify(buildWrappedSharePayload(emptySummary).components).includes("ハイライト"));
  });
});

describe("wrapped share image", () => {
  it("replaces styled letters and removes emoji the bundled font cannot draw", () => {
    assert.equal(toDrawableText("𝓛𝓾𝓷𝓪🌙 ちゃん👨‍👩‍👧🇯🇵1️⃣"), "Luna ちゃん1");
    assert.equal(toDrawableText("🔥🔥"), "");
    // Discord で空白の名前に使われる、目に見えない文字
    assert.equal(toDrawableText("\u3164\u2800\u200B"), "");
  });

  it("breaks archetype titles between words, never before a particle", () => {
    assert.deepEqual(splitTitle("真夜中の語り部"), ["真夜中の", "語り部"]);
    assert.deepEqual(splitTitle("熟考する詩人"), ["熟考する", "詩人"]);
    assert.deepEqual(splitTitle("バランス型レギュラー"), ["バランス型", "レギュラー"]);
    assert.deepEqual(splitTitle("VCの主"), ["VCの主"]);
  });

  it("spreads members over every design and keeps the choice stable within a year", () => {
    const counts = new Map<string, number>();
    for (let index = 0; index < 500; index += 1) {
      const userId = String(100000000000000000n + BigInt(index));
      const design = pickWrappedShareDesign(userId, 2027);
      assert.equal(pickWrappedShareDesign(userId, 2027), design);
      counts.set(design, (counts.get(design) ?? 0) + 1);
    }
    assert.deepEqual([...counts.keys()].sort(), Object.keys(WRAPPED_SHARE_DESIGNS).sort());
    // 500人を5種類に分けるので平均100人。極端な偏りだけを検出する
    assert.ok(Math.min(...counts.values()) > 60);
  });

  it("renders every design as a 1600x900 PNG without records, an avatar, or a drawable name", async () => {
    const emptySummary: WrappedSummary = {
      ...createSampleSummary(),
      displayName: "🔥",
      totalMessages: 0,
      totalVoiceSeconds: 0,
      activeDays: 0,
      topGames: [],
      monthlyMessages: new Array<number>(12).fill(0),
      dailyMessages: new Map(),
    };
    for (const design of Object.keys(WRAPPED_SHARE_DESIGNS)) {
      const userIds = Array.from({ length: 200 }, (_, index) => `u${index}`);
      const userId = userIds.find((id) => pickWrappedShareDesign(id, emptySummary.year) === design)!;
      const image = await renderWrappedShareImage(
        { ...emptySummary, userId },
        { partnerName: null, avatar: Buffer.from("not an image") },
      );
      assert.equal(image.subarray(1, 4).toString("latin1"), "PNG", design);
      assert.equal(image.readUInt32BE(16), 1600);
      assert.equal(image.readUInt32BE(20), 900);
    }
  });

  it("attaches the image, and falls back to the text card when rendering fails", async (t) => {
    t.mock.method(globalThis, "fetch", async () => {
      throw new Error("offline");
    });
    const warnings: unknown[] = [];
    const deps = {
      log: { warn: (details: unknown) => warnings.push(details) },
    } as unknown as Parameters<typeof buildWrappedShareMessage>[0];
    const summary = createSampleSummary();
    const params = { guild: null, avatarUrl: "https://example.com/avatar.png", canAttachFiles: true };

    const imageMessage = await buildWrappedShareMessage(deps, { ...params, summary });
    assert.equal(imageMessage.files?.[0]?.name, "wrapped-2026.png");
    assert.ok(JSON.stringify(imageMessage.components).includes("attachment://wrapped-2026.png"));
    assert.equal(warnings.length, 0);

    // 描画に必要なデータを壊して、画像作成だけを失敗させる
    const brokenSummary = { ...summary, monthlyMessages: null } as unknown as WrappedSummary;
    const textMessage = await buildWrappedShareMessage(deps, { ...params, summary: brokenSummary });
    assert.equal(textMessage.files, undefined);
    assert.ok(JSON.stringify(textMessage.components).includes("ハイライト"));
    assert.equal(warnings.length, 1);
  });
});

describe("determineArchetype", () => {
  const HOUR = 3600;

  function createMetrics(overrides: Partial<ArchetypeMetricValues>): ArchetypeMetricValues {
    return {
      streamSeconds: new Map(),
      lateNightRatio: new Map(),
      reactionsGiven: new Map(),
      aiQueryCount: new Map(),
      typingAbandonedRatio: new Map(),
      topGameSeconds: new Map(),
      voiceSeconds: new Map(),
      messageCount: new Map(Array.from({ length: 10 }, (_, index) => [`u${index + 1}`, 1000 - index])),
      ...overrides,
    };
  }

  it("picks the metric with the best server rank instead of a fixed order", () => {
    // u2 は画面共有も多いが2位、リアクションは1位
    const metrics = createMetrics({
      streamSeconds: new Map([["u1", 100 * HOUR], ["u2", 50 * HOUR]]),
      reactionsGiven: new Map([["u2", 500], ["u1", 100]]),
    });
    assert.equal(determineArchetype("u1", metrics).title, "L4の配信隊長");
    assert.equal(determineArchetype("u2", metrics).title, "リアクション職人");
  });

  it("ignores tiny values and ranks outside the top 20 percent", () => {
    const metrics = createMetrics({ aiQueryCount: new Map([["u3", 9]]) });
    // 10人中2位までが対象。u3 は発言数3位で、AI 利用は1位でも下限未満
    assert.equal(determineArchetype("u2", metrics).title, "L4のムードメーカー");
    assert.equal(determineArchetype("u3", metrics).title, "バランス型レギュラー");
    assert.equal(determineArchetype("unknown", metrics).title, "静かなる観測者");
  });

  it("does not let members without messages widen the chat ranking", () => {
    const lurkers = new Map(Array.from({ length: 170 }, (_, index) => [`lurker${index}`, 60]));
    const metrics = createMetrics({ topGameSeconds: lurkers });
    // 発言者は10人なので、ゲームだけの人が何人いても発言数の候補は2位まで
    assert.equal(determineArchetype("u8", metrics).title, "バランス型レギュラー");
    assert.equal(determineArchetype("lurker1", metrics).title, "静かなる観測者");
  });

  it("does not call an ordinary late-night share a night type", () => {
    const metrics = createMetrics({ lateNightRatio: new Map([["u9", 0.29]]) });
    assert.equal(determineArchetype("u9", metrics).title, "バランス型レギュラー");
  });

  it("uses the night title for voice-heavy late-night members", () => {
    const metrics = createMetrics({
      voiceSeconds: new Map([["u5", 80 * HOUR]]),
      lateNightRatio: new Map([["u5", 0.3], ["u1", 0.9]]),
    });
    assert.equal(determineArchetype("u5", metrics).title, "深夜のVC住人");
  });
});

describe("WrappedSessionTracker.reconcileFromGuild", () => {
  it("closes old voice segments/co-presence and re-seeds moved and newly joined members", async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const recordQuery = async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      return { rows: [], rowCount: 0 };
    };
    const fakePool = {
      query: recordQuery,
      connect: async () => ({
        query: recordQuery,
        release: () => undefined,
      }),
    } as unknown as WrappedPgPool;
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

function createEmptyWrappedLegacyQueries(): WrappedLegacyQueries {
  return {
    queryLegacyMessageStatsRows: async () => [],
    queryLegacyMessageRankCountRows: async () => [],
    queryYearlyServerVoiceSecondsRows: async () => [],
    queryYearlyUserVoiceSessionRows: async () => [],
    queryTopUserStampUsageRows: async () => [],
    queryUserSenryuCountInRange: async () => "0",
    queryUserTimeoutIncidentCountInRange: async () => "0",
  };
}

describe("handleWrappedButton summary cache", () => {
  it("keeps the first result while the member keeps turning pages", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2027-12-31T03:00:00.000Z") });
    let queryCount = 0;
    const pool = {
      query: async () => {
        queryCount += 1;
        return { rows: [], rowCount: 0 };
      },
    } as unknown as PgQueryable;
    const deps = {
      config: { GUILD_ID: "g-cache" },
      mainPgPool: pool,
      messageLogPgPool: pool,
      vcTimePgPool: pool,
      wrappedLegacyQueries: createEmptyWrappedLegacyQueries(),
      log: { warn: () => undefined },
    } as unknown as Parameters<typeof handleWrappedButton>[1];
    const press = (customId: string) => handleWrappedButton({
      customId,
      guildId: "g-cache",
      user: { id: "u-cache", displayName: "Cache", displayAvatarURL: () => "" },
      member: { displayName: "Cache" },
      deferReply: async () => undefined,
      deferUpdate: async () => undefined,
      editReply: async () => undefined,
    } as unknown as ButtonInteraction, deps);

    await press("wrapped:open:2027");
    const firstCount = queryCount;
    assert.ok(firstCount > 0);

    // 20分おきの操作なら、合計が保持時間の30分を超えても集計し直さない
    t.mock.timers.tick(20 * 60 * 1000);
    await press("wrapped:page:2027:1");
    t.mock.timers.tick(20 * 60 * 1000);
    await press("wrapped:page:2027:2");
    assert.equal(queryCount, firstCount);

    // 30分を超えて操作が無ければ、新しく集計する
    t.mock.timers.tick(31 * 60 * 1000);
    await press("wrapped:open:2027");
    assert.ok(queryCount > firstCount);
  });
});

describe("handleWrappedButton open", () => {
  it("replies with the image and a share button for 2026, and with pages otherwise", async () => {
    const pool = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as PgQueryable;
    const deps = {
      config: { GUILD_ID: "g-open" },
      mainPgPool: pool,
      messageLogPgPool: pool,
      vcTimePgPool: pool,
      wrappedLegacyQueries: createEmptyWrappedLegacyQueries(),
      log: { warn: () => undefined },
    } as unknown as Parameters<typeof handleWrappedButton>[1];
    const open = async (year: number, canAttachFiles: boolean) => {
      const deferred: unknown[] = [];
      const replies: Array<{ files?: unknown[]; components?: unknown[] }> = [];
      await handleWrappedButton({
        customId: `wrapped:open:${year}`,
        guildId: "g-open",
        guild: null,
        user: { id: "u-open", displayName: "Open", displayAvatarURL: () => "" },
        member: { displayName: "Open" },
        appPermissions: { has: () => canAttachFiles },
        deferReply: async (options: unknown) => deferred.push(options),
        editReply: async (payload: { files?: unknown[] }) => replies.push(payload),
      } as unknown as ButtonInteraction, deps);

      // 画像でもページでも、押した本人だけに1回返す
      assert.deepEqual(deferred, [{ flags: MessageFlags.Ephemeral }]);
      assert.equal(replies.length, 1);
      return replies[0]!;
    };

    const imageReply = await open(2026, true);
    assert.deepEqual(Object.keys(imageReply), ["files", "components"]);
    assert.equal(imageReply.files?.length, 1);
    // ページ切替は付けず、ボタンはシェアの1つだけにする
    const customIds = JSON.stringify(imageReply.components).match(/wrapped:[^"]+/g);
    assert.deepEqual(customIds, ["wrapped:share:2026"]);

    for (const pageReply of [await open(2026, false), await open(2027, true)]) {
      assert.equal(pageReply.files, undefined);
      assert.ok(pageReply.components?.length);
    }
  });
});

describe("handleWrappedButton share guards", () => {
  it("shares for a member without records, with or without the bot's attach permission", async () => {
    const pool = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as PgQueryable;
    const warnings: unknown[] = [];
    const deps = {
      config: { GUILD_ID: "g-share" },
      mainPgPool: pool,
      messageLogPgPool: pool,
      vcTimePgPool: pool,
      wrappedLegacyQueries: createEmptyWrappedLegacyQueries(),
      log: { warn: (details: unknown) => warnings.push(details) },
    } as unknown as Parameters<typeof handleWrappedButton>[1];

    for (const canAttachFiles of [true, false]) {
      const sent: Array<{ files?: unknown[] }> = [];
      const replies: unknown[] = [];
      await handleWrappedButton({
        customId: "wrapped:share:2027",
        guildId: "g-share",
        guild: null,
        user: { id: `u-share-${canAttachFiles}`, displayName: "Share", displayAvatarURL: () => "" },
        member: { displayName: "Share" },
        channel: { isThread: () => false, send: async (payload: { files?: unknown[] }) => sent.push(payload) },
        memberPermissions: { has: () => true },
        appPermissions: { has: () => canAttachFiles },
        deferReply: async () => undefined,
        editReply: async (payload: unknown) => replies.push(payload),
      } as unknown as ButtonInteraction, deps);

      assert.equal(sent.length, 1);
      assert.equal(sent[0]!.files?.length, canAttachFiles ? 1 : undefined);
      assert.ok(JSON.stringify(replies).includes("シェアしました"));
    }
    assert.equal(warnings.length, 0);
  });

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
