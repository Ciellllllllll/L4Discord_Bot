import assert from "node:assert/strict";
import { ComponentType } from "discord.js";
import {
  cacheYouTubeWatcherVideo,
  recoverYouTubeWatcherVideoCacheReferenceCandidate,
  scanYouTubeWatcher,
  saveYouTubeWatcherVideoCacheReference,
  saveYouTubeWatcherReferenceRecoveryPending,
  shouldMarkYouTubeWatcherPostFailed,
  startYouTubeWatcher,
} from "./youtubeWatcherWatcher.js";
import { YouTubeVideoCacheReferenceRecoveryError } from "../youtube/youtubeVideoCacheMaintenance.js";
import type { YouTubeFeedEntry } from "./youtubeRss.js";

const entry = {
  videoId: "video-1",
  title: "T".repeat(300),
  channelTitle: "テストチャンネル",
  publishedAt: "2026-08-06T12:34:56Z",
  videoUrl: "https://www.youtube.com/watch?v=video-1",
  thumbnailUrl: "https://i.ytimg.com/vi/video-1/maxresdefault.jpg",
};

// 実際のスキャンを通し、Discord送信前の保留と、RSSから消えた後の再確認を検証する。
{
  const posts = new Map<string, { entry: typeof entry; status: string; createdAt: Date }>();
  const saves: Array<{ videoId: string; status: string }> = [];
  const postStateSelects: string[] = [];
  const sent: string[] = [];
  const errorUpdates: Array<string | null> = [];
  let nowMs = Date.parse("2026-08-07T00:00:00Z");
  let releases = 0;
  const subscription = {
    id: "availability-sub", guild_id: "guild-1", youtube_channel_id: "availability-channel",
    source_url: "https://www.youtube.com/channel/availability-channel", discord_channel_id: "channel-1",
    enabled: true, last_error: null as string | null, updated_at: new Date(),
  };
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
    if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }] };
    if (sql.includes("SELECT * FROM youtube_watch_subscriptions")) return { rows: [subscription] };
    if (sql.includes("FROM youtube_watch_posts WHERE subscription_id = ANY($1::text[])")) {
      postStateSelects.push(sql.replace(/\s+/g, " ").trim());
      return { rows: [...posts.entries()]
        .sort(([, a], [, b]) =>
          new Date(a.entry.publishedAt).getTime() - new Date(b.entry.publishedAt).getTime())
        .map(([video_id, { entry: video, status, createdAt }]) => ({
          subscription_id: subscription.id,
          video_id,
          title: video.title,
          channel_title: video.channelTitle,
          published_at: video.publishedAt,
          video_url: video.videoUrl,
          thumbnail_url: video.thumbnailUrl,
          status,
          created_at: createdAt,
        })) };
    }
    if (sql.startsWith("INSERT INTO youtube_watch_posts")) {
      saves.push({ videoId: params[1] as string, status: params[8] as string });
      posts.set(params[1] as string, {
        entry: { videoId: params[1], title: params[2], channelTitle: params[3], publishedAt: params[4], videoUrl: params[5], thumbnailUrl: params[6] } as typeof entry,
        status: params[8] as string,
        createdAt: posts.get(params[1] as string)?.createdAt ?? new Date(nowMs),
      });
      return { rows: [] };
    }
    if (sql.startsWith("UPDATE youtube_watch_subscriptions SET last_error")) {
      subscription.last_error = params[0] as string | null;
      errorUpdates.push(subscription.last_error);
      return { rows: [] };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };
  const ctx = {
    config: { BOT_PROFILE: "debug", GUILD_ID: "guild-1", YOUTUBE_REQUEST_TIMEOUT_MS: 1000, ADHD_RSS_REQUEST_TIMEOUT_MS: 1000 },
    mainPgPool: { connect: async () => ({ query, release: () => { releases += 1; } }) },
    log: { warn: () => undefined },
    client: { channels: { fetch: async () => ({
      id: "channel-1", guildId: "guild-1", isTextBased: () => true,
      isDMBased: () => false, isSendable: () => true, isThread: () => false,
    }) } },
  };
  const makeEntry = (videoId: string) => ({ ...entry, videoId, videoUrl: `https://www.youtube.com/watch?v=${videoId}` });
  let entries = ["members", "premiere", "public", "check-error"].map(makeEntry);
  let feedFails = false;
  const playable = new Set(["public"]);
  let checkFails = true;
  let sendFails = false;
  const deps = {
    fetchFeed: async () => feedFails ? { ok: false as const, error: "RSS unavailable" } : { ok: true as const, entries },
    fetchFallback: async () => ({ ok: false as const, error: "fallback unavailable" }),
    isPlayable: async (videoId: string) => {
      if (videoId === "check-error" && checkFails) throw new Error("timeout");
      return playable.has(videoId);
    },
    sendNotification: async (_ctx: unknown, _target: unknown, video: YouTubeFeedEntry) => {
      assert.equal(posts.get(video.videoId)?.status, "pending");
      if (sendFails && video.videoId === "premiere") throw new Error("Discord unavailable");
      sent.push(video.videoId);
      return { message: { id: `message-${video.videoId}` } } as never;
    },
    now: () => nowMs,
  };
  await scanYouTubeWatcher(ctx as never, deps);
  assert.deepEqual(sent, ["public"]);
  // 1回のスキャンで、1購読の投稿状態を1回の SELECT でまとめて読み込む
  assert.equal(postStateSelects.length, 1);
  assert.match(
    postStateSelects[0]!,
    /FROM youtube_watch_posts WHERE subscription_id = ANY\(\$1::text\[\]\) ORDER BY subscription_id ASC, published_at ASC/,
  );
  for (const id of ["members", "premiere", "check-error"]) assert.equal(posts.get(id)?.status, "deferred");
  entries = [];
  checkFails = false;
  playable.add("check-error");
  await scanYouTubeWatcher(ctx as never, deps);
  assert.deepEqual(sent, ["public", "check-error"]);
  feedFails = true;
  playable.add("members");
  playable.add("premiere");
  sendFails = true;
  await scanYouTubeWatcher(ctx as never, deps);
  assert.deepEqual(sent, ["public", "check-error", "members"]);
  assert.equal(posts.get("premiere")?.status, "failed");
  sendFails = false;
  await scanYouTubeWatcher(ctx as never, deps);
  assert.deepEqual(sent, ["public", "check-error", "members", "premiere"]);
  await scanYouTubeWatcher(ctx as never, deps);
  assert.equal(sent.length, 4);
  assert.equal(releases, 5);

  // 保留中の動画は毎回再確認し、保存は新規・内容の変更・失敗からの再試行のときだけ行う。
  const deferredCount = 13;
  const repeatedScans = 10;
  const checkedTitles: Array<string | undefined> = [];
  const deferredDeps = {
    ...deps,
    isPlayable: async (videoId: string) => {
      // 再生状態を確認する時点で、最新の内容が保留として保存済みであることを確かめる。
      assert.equal(posts.get(videoId)?.status, "deferred");
      checkedTitles.push(posts.get(videoId)?.entry.title);
      return false;
    },
  };
  posts.clear();
  saves.length = 0;
  feedFails = false;
  entries = Array.from({ length: deferredCount }, (_, i) => ({
    ...makeEntry(`deferred-${i}`),
    publishedAt: "2026-08-06T12:34:56.000Z",
  }));
  await scanYouTubeWatcher(ctx as never, deferredDeps);
  assert.equal(saves.length, deferredCount);

  saves.length = 0;
  checkedTitles.length = 0;
  for (let i = 0; i < repeatedScans; i += 1) {
    await scanYouTubeWatcher(ctx as never, deferredDeps);
  }
  assert.equal(checkedTitles.length, deferredCount * repeatedScans);
  assert.equal(saves.length, 0);

  entries = entries.map((video, i) => i === 0 ? { ...video, title: "変更後のタイトル" } : video);
  checkedTitles.length = 0;
  await scanYouTubeWatcher(ctx as never, deferredDeps);
  assert.deepEqual(saves, [{ videoId: "deferred-0", status: "deferred" }]);
  assert.ok(checkedTitles.includes("変更後のタイトル"));

  saves.length = 0;
  posts.get("deferred-1")!.status = "failed";
  await scanYouTubeWatcher(ctx as never, deferredDeps);
  assert.deepEqual(saves, [{ videoId: "deferred-1", status: "deferred" }]);

  const baseTime = Date.parse("2026-09-01T00:00:00Z");
  const minute = 60_000;
  const hour = 60 * minute;

  // 24 時間未満の保留は、毎回のスキャンで再確認する。
  const freshEntry = { ...makeEntry("fresh-1"), publishedAt: "2026-08-31T00:00:00.000Z" };
  let freshChecks = 0;
  posts.clear();
  entries = [];
  saves.length = 0;
  sent.length = 0;
  errorUpdates.length = 0;
  feedFails = false;
  subscription.last_error = null;
  nowMs = baseTime;
  posts.set("fresh-1", {
    entry: freshEntry, status: "deferred", createdAt: new Date(baseTime - 23 * hour),
  });
  const freshDeps = {
    ...deps,
    isPlayable: async () => {
      freshChecks += 1;
      return false;
    },
  };
  for (let i = 0; i < 3; i += 1) {
    nowMs = baseTime + i * minute;
    await scanYouTubeWatcher(ctx as never, freshDeps);
  }
  assert.equal(freshChecks, 3);

  // 24 時間を超えた保留は、まだ非公開だと確認できたときだけ、次の確認まで 10 分空ける。
  const staleEntry = { ...makeEntry("stale-1"), publishedAt: "2026-08-30T00:00:00.000Z" };
  let staleChecks = 0;
  let staleCheckFails = true;
  let stalePlayable = false;
  posts.clear();
  entries = [];
  saves.length = 0;
  sent.length = 0;
  errorUpdates.length = 0;
  subscription.last_error = null;
  nowMs = baseTime;
  posts.set("stale-1", {
    entry: staleEntry, status: "deferred", createdAt: new Date(baseTime - 25 * hour),
  });
  const staleDeps = {
    ...deps,
    isPlayable: async (videoId: string) => {
      if (videoId !== "stale-1") return false;
      staleChecks += 1;
      if (staleCheckFails) throw new Error("timeout");
      return stalePlayable;
    },
  };
  const scanStaleAt = async (minutes: number, options: { recheckAllDeferred?: boolean } = {}) => {
    nowMs = baseTime + minutes * minute;
    await scanYouTubeWatcher(ctx as never, { ...staleDeps, ...options });
  };
  await scanStaleAt(0);
  assert.equal(staleChecks, 1);
  assert.equal(errorUpdates.at(-1), "動画の一般公開・再生状態を確認できなかったため、通知を保留しました。");
  assert.equal(posts.get("stale-1")?.status, "deferred");

  // 確認自体に失敗した動画は次のスキャンで確認し直し、直れば最終エラーを消す。
  staleCheckFails = false;
  await scanStaleAt(1);
  assert.equal(staleChecks, 2);
  assert.equal(errorUpdates.at(-1), null);
  await scanStaleAt(2);
  await scanStaleAt(10);
  assert.equal(staleChecks, 2);

  // 間引いた回でも、解消した RSS の失敗を最終エラーに残さない。
  subscription.last_error = "http_500";
  await scanStaleAt(10);
  assert.equal(staleChecks, 2);
  assert.equal(errorUpdates.at(-1), null);

  // 手動の実行では、10 分以内でも確認する。
  await scanStaleAt(10, { recheckAllDeferred: true });
  assert.equal(staleChecks, 3);

  // 保留でなくなった動画の確認時刻は捨て、10 分以内に再び保留になってもすぐ確認する。
  posts.get("stale-1")!.status = "sent";
  await scanStaleAt(11);
  posts.get("stale-1")!.status = "deferred";
  await scanStaleAt(12);
  assert.equal(staleChecks, 4);

  stalePlayable = true;
  await scanStaleAt(21);
  assert.equal(staleChecks, 4);
  await scanStaleAt(22);
  assert.equal(staleChecks, 5);
  assert.ok(sent.includes("stale-1"));
  assert.equal(posts.get("stale-1")?.status, "sent");

  // 送信に失敗した行は、古くても毎回のスキャンで再確認する。
  const failedEntry = { ...makeEntry("failed-old"), publishedAt: "2026-08-29T00:00:00.000Z" };
  let failedChecks = 0;
  posts.clear();
  entries = [];
  saves.length = 0;
  sent.length = 0;
  errorUpdates.length = 0;
  subscription.last_error = null;
  nowMs = baseTime;
  posts.set("failed-old", {
    entry: failedEntry, status: "failed", createdAt: new Date(baseTime - 30 * hour),
  });
  const failedDeps = {
    ...deps,
    isPlayable: async () => {
      failedChecks += 1;
      return true;
    },
    sendNotification: async () => {
      throw new Error("Discord unavailable");
    },
  };
  for (let i = 0; i < 3; i += 1) {
    nowMs = baseTime + i * minute;
    await scanYouTubeWatcher(ctx as never, failedDeps);
  }
  assert.equal(failedChecks, 3);
  assert.equal(posts.get("failed-old")?.status, "failed");

  // フィードの内容が変わった古い保留は、10 分待たずに確認する。
  const changedEntry = {
    ...makeEntry("changed-1"), title: "元のタイトル", publishedAt: "2026-08-28T00:00:00.000Z",
  };
  let changedChecks = 0;
  posts.clear();
  entries = [changedEntry];
  saves.length = 0;
  sent.length = 0;
  errorUpdates.length = 0;
  subscription.last_error = null;
  nowMs = baseTime;
  posts.set("changed-1", {
    entry: changedEntry, status: "deferred", createdAt: new Date(baseTime - 25 * hour),
  });
  const changedDeps = {
    ...deps,
    isPlayable: async () => {
      changedChecks += 1;
      return false;
    },
  };
  await scanYouTubeWatcher(ctx as never, changedDeps);
  nowMs = baseTime + minute;
  await scanYouTubeWatcher(ctx as never, changedDeps);
  assert.equal(changedChecks, 1);
  entries = [{ ...changedEntry, title: "変更後のタイトル" }];
  saves.length = 0;
  nowMs = baseTime + 2 * minute;
  await scanYouTubeWatcher(ctx as never, changedDeps);
  assert.equal(changedChecks, 2);
  assert.deepEqual(saves, [{ videoId: "changed-1", status: "deferred" }]);
  nowMs = baseTime + 3 * minute;
  await scanYouTubeWatcher(ctx as never, changedDeps);
  assert.equal(changedChecks, 2);
}

// 複数購読でも、投稿状態は1回の SELECT にまとめ、購読ごとの状態で処理する。
{
  const postStateSelects: Array<{ sql: string; params: unknown[] | undefined }> = [];
  const sentNotifications: string[] = [];
  const saves: Array<{ subscriptionId: string; videoId: string; status: string }> = [];
  let subscriptions = ["a", "b"].map((suffix) => ({
    id: `sub-${suffix}`,
    guild_id: "guild-1",
    youtube_channel_id: `channel-${suffix}`,
    source_url: `https://www.youtube.com/channel/channel-${suffix}`,
    discord_channel_id: `discord-${suffix}`,
    enabled: true,
    last_error: null as string | null,
    updated_at: new Date("2026-08-01T00:00:00Z"),
  }));
  const postRows = [
    {
      subscription_id: "sub-a",
      video_id: "shared-video",
      title: "共有動画",
      channel_title: "チャンネルA",
      published_at: "2026-08-01T00:00:00.000Z",
      video_url: "https://www.youtube.com/watch?v=shared-video",
      thumbnail_url: null,
      status: "sent",
      created_at: new Date("2026-08-01T00:05:00Z"),
    },
    {
      subscription_id: "sub-b",
      video_id: "b-deferred",
      title: "保留動画",
      channel_title: "チャンネルB",
      published_at: "2026-08-01T00:00:00.000Z",
      video_url: "https://www.youtube.com/watch?v=b-deferred",
      thumbnail_url: null,
      status: "deferred",
      created_at: new Date("2026-08-01T00:05:00Z"),
    },
  ];
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
    if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }] };
    if (sql.includes("SELECT * FROM youtube_watch_subscriptions")) return { rows: subscriptions };
    if (sql.includes("FROM youtube_watch_posts WHERE subscription_id = ANY($1::text[])")) {
      postStateSelects.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
      const subscriptionIds = params[0] as string[];
      return {
        rows: postRows
          .filter((row) => subscriptionIds.includes(row.subscription_id))
          .sort((a, b) =>
            a.subscription_id.localeCompare(b.subscription_id)
            || new Date(a.published_at).getTime() - new Date(b.published_at).getTime()),
      };
    }
    if (sql.startsWith("INSERT INTO youtube_watch_posts")) {
      saves.push({
        subscriptionId: params[0] as string,
        videoId: params[1] as string,
        status: params[8] as string,
      });
      return { rows: [] };
    }
    if (sql.startsWith("UPDATE youtube_watch_subscriptions SET last_error")) {
      return { rows: [] };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };
  const ctx = {
    config: {
      BOT_PROFILE: "debug",
      GUILD_ID: "guild-1",
      YOUTUBE_REQUEST_TIMEOUT_MS: 1000,
      ADHD_RSS_REQUEST_TIMEOUT_MS: 1000,
    },
    mainPgPool: { connect: async () => ({ query, release: () => undefined }) },
    log: { warn: () => undefined },
    client: {
      channels: {
        fetch: async (id: string) => ({
          id,
          guildId: "guild-1",
          isTextBased: () => true,
          isDMBased: () => false,
          isSendable: () => true,
          isThread: () => false,
        }),
      },
    },
  };
  const makeEntry = (videoId: string, publishedAt: string) => ({
    ...entry,
    videoId,
    publishedAt,
    videoUrl: `https://www.youtube.com/watch?v=${videoId}`,
  });
  const scanDeps = {
    fetchFeed: async (channelId: string) => ({
      ok: true as const,
      entries: channelId === "channel-a"
        ? [
          makeEntry("shared-video", "2026-08-01T00:00:00.000Z"),
          makeEntry("a-new", "2026-08-01T02:00:00.000Z"),
        ]
        : [makeEntry("shared-video", "2026-08-01T02:00:00.000Z")],
    }),
    fetchFallback: async () => ({ ok: false as const, error: "unused" }),
    isPlayable: async () => true,
    sendNotification: async (_ctx: unknown, target: { id: string }, video: YouTubeFeedEntry) => {
      sentNotifications.push(`${target.id}:${video.videoId}`);
      return { message: { id: `message-${video.videoId}` } } as never;
    },
    now: () => Date.parse("2026-08-02T00:00:00Z"),
  };

  await scanYouTubeWatcher(ctx as never, scanDeps);

  assert.equal(postStateSelects.length, 1);
  assert.match(
    postStateSelects[0]!.sql,
    /FROM youtube_watch_posts WHERE subscription_id = ANY\(\$1::text\[\]\) ORDER BY subscription_id ASC, published_at ASC/,
  );
  assert.deepEqual(postStateSelects[0]!.params, [["sub-a", "sub-b"]]);
  // sub-a の通知済み動画は sub-b では通知し、sub-b の保留動画も再試行する
  assert.deepEqual(
    sentNotifications,
    ["discord-a:a-new", "discord-b:b-deferred", "discord-b:shared-video"],
  );
  assert.deepEqual(
    saves.map((save) => `${save.subscriptionId}:${save.videoId}:${save.status}`),
    [
      "sub-a:a-new:deferred",
      "sub-a:a-new:pending",
      "sub-a:a-new:sent",
      "sub-b:b-deferred:pending",
      "sub-b:b-deferred:sent",
      "sub-b:shared-video:deferred",
      "sub-b:shared-video:pending",
      "sub-b:shared-video:sent",
    ],
  );

  // 購読が0件のときは、投稿状態の SELECT を発行しない
  subscriptions = [];
  await scanYouTubeWatcher(ctx as never, scanDeps);
  assert.equal(postStateSelects.length, 1);
  assert.equal(sentNotifications.length, 3);
}

const noPublicWatcher = startYouTubeWatcher({
  config: {
    BOT_PROFILE: "production",
    ADHD_WATCHER_ENABLED: true,
    ADHD_VIDEO_PUBLIC_BASE_URL: undefined,
  },
  mainPgPool: { connect: async () => { throw new Error("scan not needed for this startup test"); } },
  log: { warn: () => undefined },
} as never);
assert.notEqual(noPublicWatcher, null);
noPublicWatcher?.stop();
assert.equal(startYouTubeWatcher({ config: { BOT_PROFILE: "debug", ADHD_WATCHER_ENABLED: false } } as never), null);

assert.equal(shouldMarkYouTubeWatcherPostFailed(false, new Error("send failed")), true);
assert.equal(shouldMarkYouTubeWatcherPostFailed(true, new Error("reference save failed")), false);
assert.equal(
  shouldMarkYouTubeWatcherPostFailed(true, new YouTubeVideoCacheReferenceRecoveryError(true, new Error("recovery failed"))),
  true,
);
assert.equal(
  shouldMarkYouTubeWatcherPostFailed(true, new YouTubeVideoCacheReferenceRecoveryError(true, { code: 10008 })),
  true,
);
assert.equal(
  shouldMarkYouTubeWatcherPostFailed(true, new YouTubeVideoCacheReferenceRecoveryError(false, new Error("recovery failed"))),
  false,
);
const pendingReferenceWrites: Array<{ status: string; messageId?: string; error?: string }> = [];
await saveYouTubeWatcherReferenceRecoveryPending({
  savePost: async (_subscriptionId: string, _entry: unknown, input: { status: string; messageId?: string; error?: string }) => { pendingReferenceWrites.push(input); },
} as never, "subscription-pending", entry, { message: { id: "message-pending" } } as never);
assert.deepEqual(pendingReferenceWrites, [{
  status: "pending",
  messageId: "message-pending",
  error: "youtube_video_cache_reference_recovery_pending",
}]);

const recoveryCandidate = {
  subscriptionId: "subscription-recovery",
  guildId: "guild-recovery",
  discordChannelId: "channel-recovery",
  discordMessageId: "message-recovery",
  entry: { ...entry, videoId: "video-recovery" },
};
const recoveryLegacyWrites: Array<{ status: string; messageId?: string; error?: string; durableMediaUrl?: string | null }> = [];
let recoveryUpserts = 0;
let recoverySends = 0;
let recoveryEditPayload: unknown;
await recoverYouTubeWatcherVideoCacheReferenceCandidate({
  config: {
    ADHD_VIDEO_FILES_DIR: "C:\\adhd-videos",
    ADHD_VIDEO_PUBLIC_BASE_URL: undefined,
    YOUTUBE_REQUEST_TIMEOUT_MS: 1_000,
  },
  client: {
    user: { id: "bot-1" },
    channels: {
      fetch: async () => ({
        messages: {
          fetch: async () => ({
            author: { id: "bot-1" },
            components: [{ toJSON: () => ({
              type: ComponentType.Container,
              components: [{ type: ComponentType.MediaGallery, items: [{ media: { url: "https://media.example/old-vps.mp4" } }] }],
            }) }],
            edit: async (payload: unknown) => { recoveryEditPayload = payload; },
            send: async () => { recoverySends += 1; },
          }),
        },
      }),
    },
  },
  log: { warn: () => undefined },
} as never, {
  savePost: async (_subscriptionId: string, _entry: unknown, input: { status: string; messageId?: string; error?: string; durableMediaUrl?: string | null }) => { recoveryLegacyWrites.push(input); },
} as never, {
  withVideoCacheLock: async <T>(run: () => Promise<T>): Promise<T> => run(),
  upsertVideoCacheReference: async () => { recoveryUpserts += 1; },
  updateVideoCacheReferenceMedia: async () => undefined,
} as never, recoveryCandidate, {
  videoExists: async () => false,
  resolveMedia: async () => ({ status: "ok", mediaUrl: "https://rr.example.googlevideo.com/recovery.mp4" }),
});
assert.equal(recoveryUpserts, 1);
assert.equal(recoverySends, 0);
const recoveryEditJson = JSON.stringify(recoveryEditPayload);
assert.equal(recoveryEditJson.includes("media.example/old-vps.mp4"), false);
assert.equal(recoveryEditJson.includes("rr.example.googlevideo.com/recovery.mp4"), true);
assert.deepEqual(recoveryLegacyWrites, [{
  status: "sent",
  messageId: "message-recovery",
  durableMediaUrl: null,
}]);

let thumbnailRecoveryEdit: unknown;
const thumbnailRecoveryWrites: Array<{ status: string; messageId?: string; durableMediaUrl?: string | null }> = [];
let thumbnailRecoveryUpserts = 0;
await recoverYouTubeWatcherVideoCacheReferenceCandidate({
  config: {
    ADHD_VIDEO_FILES_DIR: "C:\\adhd-videos",
    ADHD_VIDEO_PUBLIC_BASE_URL: undefined,
    YOUTUBE_REQUEST_TIMEOUT_MS: 1_000,
  },
  client: {
    user: { id: "bot-1" },
    channels: { fetch: async () => ({ messages: { fetch: async () => ({
      author: { id: "bot-1" },
      components: [{ toJSON: () => ({
        type: ComponentType.Container,
        components: [{ type: ComponentType.MediaGallery, items: [{ media: { url: "https://media.example/old-vps.mp4" } }] }],
      }) }],
      edit: async (payload: unknown) => { thumbnailRecoveryEdit = payload; },
    }) } }) },
  },
  log: { warn: () => undefined },
} as never, {
  savePost: async (_subscriptionId: string, _entry: unknown, input: { status: string; messageId?: string; durableMediaUrl?: string | null }) => { thumbnailRecoveryWrites.push(input); },
} as never, {
  withVideoCacheLock: async <T>(run: () => Promise<T>): Promise<T> => run(),
  upsertVideoCacheReference: async () => { thumbnailRecoveryUpserts += 1; },
  updateVideoCacheReferenceMedia: async () => undefined,
} as never, recoveryCandidate, {
  videoExists: async () => false,
  resolveMedia: async () => ({ status: "fallback", reason: "unavailable" }),
});
const thumbnailRecoveryJson = JSON.stringify(thumbnailRecoveryEdit);
assert.equal(thumbnailRecoveryJson.includes(entry.thumbnailUrl), false);
assert.equal(thumbnailRecoveryJson.includes("https://i.ytimg.com/vi/video-recovery/hqdefault.jpg"), false);
assert.equal(thumbnailRecoveryJson.includes("https://media.example/old-vps.mp4"), false);
assert.equal(thumbnailRecoveryUpserts, 1);
assert.deepEqual(thumbnailRecoveryWrites, [{
  status: "sent",
  messageId: "message-recovery",
  durableMediaUrl: null,
}]);

const temporaryRecoveryWrites: Array<{ status: string; messageId?: string; error?: string }> = [];
await recoverYouTubeWatcherVideoCacheReferenceCandidate({
  config: {},
  client: { channels: { fetch: async () => { throw new Error("Discord temporary failure"); } } },
  log: { warn: () => undefined },
} as never, {
  savePost: async (_subscriptionId: string, _entry: unknown, input: { status: string; messageId?: string; error?: string }) => { temporaryRecoveryWrites.push(input); },
} as never, {} as never, recoveryCandidate);
assert.deepEqual(temporaryRecoveryWrites, [{
  status: "pending",
  messageId: "message-recovery",
  error: "youtube_video_cache_reference_recovery_pending",
}]);

const unknownRecoveryWrites: Array<{ status: string; messageId?: string; error?: string }> = [];
await recoverYouTubeWatcherVideoCacheReferenceCandidate({
  config: {},
  client: { channels: { fetch: async () => ({ messages: { fetch: async () => { throw { code: 10008 }; } } }) } },
  log: { warn: () => undefined },
} as never, {
  savePost: async (_subscriptionId: string, _entry: unknown, input: { status: string; messageId?: string; error?: string }) => { unknownRecoveryWrites.push(input); },
} as never, {} as never, recoveryCandidate);
assert.deepEqual(unknownRecoveryWrites, [{
  status: "failed",
  messageId: "message-recovery",
  error: "youtube_video_cache_reference_recovery_pending",
}]);

const compensationRecoveryWrites: Array<{ status: string; messageId?: string; error?: string }> = [];
await recoverYouTubeWatcherVideoCacheReferenceCandidate({
  config: { ADHD_VIDEO_FILES_DIR: "C:\\adhd-videos", YOUTUBE_REQUEST_TIMEOUT_MS: 1_000 },
  client: {
    user: { id: "bot-1" },
    channels: { fetch: async () => ({ messages: { fetch: async () => ({
      author: { id: "bot-1" },
      components: [{ toJSON: () => ({ type: ComponentType.Container, components: [] }) }],
      edit: async () => { throw new Error("Discord temporary failure"); },
    }) } }) },
  },
  log: { warn: () => undefined },
} as never, {
  savePost: async (_subscriptionId: string, _entry: unknown, input: { status: string; messageId?: string; error?: string }) => { compensationRecoveryWrites.push(input); },
} as never, {
  withVideoCacheLock: async <T>(run: () => Promise<T>): Promise<T> => run(),
  upsertVideoCacheReference: async () => { throw new Error("database unavailable"); },
  updateVideoCacheReferenceMedia: async () => undefined,
} as never, recoveryCandidate, {
  videoExists: async () => true,
  resolveMedia: async () => ({ status: "fallback", reason: "unavailable" }),
});
assert.deepEqual(compensationRecoveryWrites, [{
  status: "pending",
  messageId: "message-recovery",
  error: "youtube_video_cache_reference_recovery_pending",
}]);

const temporaryEditWrites: Array<{ status: string; messageId?: string; error?: string }> = [];
let temporaryEditUpserts = 0;
await recoverYouTubeWatcherVideoCacheReferenceCandidate({
  config: { ADHD_VIDEO_FILES_DIR: "C:\\adhd-videos", YOUTUBE_REQUEST_TIMEOUT_MS: 1_000 },
  client: {
    user: { id: "bot-1" },
    channels: { fetch: async () => ({ messages: { fetch: async () => ({
      author: { id: "bot-1" },
      components: [{ toJSON: () => ({ type: ComponentType.Container, components: [] }) }],
      edit: async () => { throw new Error("Discord temporary failure"); },
    }) } }) },
  },
  log: { warn: () => undefined },
} as never, {
  savePost: async (_subscriptionId: string, _entry: unknown, input: { status: string; messageId?: string; error?: string }) => { temporaryEditWrites.push(input); },
} as never, {
  withVideoCacheLock: async <T>(run: () => Promise<T>): Promise<T> => run(),
  upsertVideoCacheReference: async () => { temporaryEditUpserts += 1; },
  updateVideoCacheReferenceMedia: async () => undefined,
} as never, recoveryCandidate, {
  videoExists: async () => false,
  resolveMedia: async () => ({ status: "fallback", reason: "unavailable" }),
});
assert.equal(temporaryEditUpserts, 0);
assert.deepEqual(temporaryEditWrites, [{
  status: "pending",
  messageId: "message-recovery",
  error: "youtube_video_cache_reference_recovery_pending",
}]);

const unknownEditWrites: Array<{ status: string; messageId?: string; error?: string }> = [];
await recoverYouTubeWatcherVideoCacheReferenceCandidate({
  config: { ADHD_VIDEO_FILES_DIR: "C:\\adhd-videos", YOUTUBE_REQUEST_TIMEOUT_MS: 1_000 },
  client: {
    user: { id: "bot-1" },
    channels: { fetch: async () => ({ messages: { fetch: async () => ({
      author: { id: "bot-1" },
      components: [{ toJSON: () => ({ type: ComponentType.Container, components: [] }) }],
      edit: async () => { throw { code: 10008 }; },
    }) } }) },
  },
  log: { warn: () => undefined },
} as never, {
  savePost: async (_subscriptionId: string, _entry: unknown, input: { status: string; messageId?: string; error?: string }) => { unknownEditWrites.push(input); },
} as never, {} as never, recoveryCandidate, {
  videoExists: async () => false,
  resolveMedia: async () => ({ status: "fallback", reason: "unavailable" }),
});
assert.deepEqual(unknownEditWrites, [{
  status: "failed",
  messageId: "message-recovery",
  error: "youtube_video_cache_reference_recovery_pending",
}]);

let vpsRecoveryEdit: unknown;
const vpsRecoveryWrites: Array<{ status: string; messageId?: string; durableMediaUrl?: string | null }> = [];
await recoverYouTubeWatcherVideoCacheReferenceCandidate({
  config: {
    ADHD_VIDEO_FILES_DIR: "C:\\adhd-videos",
    ADHD_VIDEO_PUBLIC_BASE_URL: "https://media.example/adhd/",
    YOUTUBE_REQUEST_TIMEOUT_MS: 1_000,
  },
  client: {
    user: { id: "bot-1" },
    channels: { fetch: async () => ({ messages: { fetch: async () => ({
      author: { id: "bot-1" },
      components: [{ toJSON: () => ({
        type: ComponentType.Container,
        components: [{ type: ComponentType.MediaGallery, items: [{ media: { url: "https://rr.example.googlevideo.com/old.mp4" } }] }],
      }) }],
      edit: async (payload: unknown) => { vpsRecoveryEdit = payload; },
    }) } }) },
  },
  log: { warn: () => undefined },
} as never, {
  savePost: async (_subscriptionId: string, _entry: unknown, input: { status: string; messageId?: string; durableMediaUrl?: string | null }) => { vpsRecoveryWrites.push(input); },
} as never, {
  withVideoCacheLock: async <T>(run: () => Promise<T>): Promise<T> => run(),
  upsertVideoCacheReference: async () => undefined,
  updateVideoCacheReferenceMedia: async () => undefined,
} as never, recoveryCandidate, { videoExists: async () => true });
const vpsRecoveryJson = JSON.stringify(vpsRecoveryEdit);
assert.equal(vpsRecoveryJson.includes("rr.example.googlevideo.com/old.mp4"), false);
assert.equal(vpsRecoveryJson.includes("https://media.example/adhd/video-recovery.mp4"), true);
assert.deepEqual(vpsRecoveryWrites, [{
  status: "sent",
  messageId: "message-recovery",
  durableMediaUrl: "https://media.example/adhd/video-recovery.mp4",
}]);

let noneRecoveryEdit: unknown;
const noneRecoveryWrites: Array<{ status: string; messageId?: string; durableMediaUrl?: string | null }> = [];
await recoverYouTubeWatcherVideoCacheReferenceCandidate({
  config: { ADHD_VIDEO_FILES_DIR: "C:\\adhd-videos", YOUTUBE_REQUEST_TIMEOUT_MS: 1_000 },
  client: {
    user: { id: "bot-1" },
    channels: { fetch: async () => ({ messages: { fetch: async () => ({
      author: { id: "bot-1" },
      components: [{ toJSON: () => ({
        type: ComponentType.Container,
        components: [{ type: ComponentType.MediaGallery, items: [{ media: { url: "https://media.example/old-vps-none.mp4" } }] }],
      }) }],
      edit: async (payload: unknown) => { noneRecoveryEdit = payload; },
    }) } }) },
  },
  log: { warn: () => undefined },
} as never, {
  savePost: async (_subscriptionId: string, _entry: unknown, input: { status: string; messageId?: string; durableMediaUrl?: string | null }) => { noneRecoveryWrites.push(input); },
} as never, {
  withVideoCacheLock: async <T>(run: () => Promise<T>): Promise<T> => run(),
  upsertVideoCacheReference: async () => undefined,
  updateVideoCacheReferenceMedia: async () => undefined,
} as never, recoveryCandidate, {
  videoExists: async () => false,
  resolveMedia: async () => ({ status: "fallback", reason: "unavailable" }),
});
const noneRecoveryJson = JSON.stringify(noneRecoveryEdit);
assert.equal(noneRecoveryJson.includes("media.example/old-vps-none.mp4"), false);
assert.equal(noneRecoveryJson.includes("MediaGallery"), false);
assert.deepEqual(noneRecoveryWrites, [{ status: "sent", messageId: "message-recovery", durableMediaUrl: null }]);

console.log("youtubeWatcherWatcher.spec.ts: all assertions passed");

// RED: production の保存結果は送信に使える明示的な媒体状態へ変換され、
// キャッシュ全体ロック内で一度だけ保存する。
const cacheCallOrder: string[] = [];
let persistedOptions: Record<string, unknown> | undefined;
const cachedMedia = await cacheYouTubeWatcherVideo({
  config: {
    BOT_PROFILE: "production",
    ADHD_VIDEO_FILES_DIR: "C:\\adhd-videos",
    ADHD_VIDEO_PUBLIC_BASE_URL: "https://media.example/adhd/",
    ADHD_VIDEO_MIN_FREE_BYTES: 1_000,
    ADHD_VIDEO_CACHE_MAX_BYTES: 2_000,
    ADHD_VIDEO_RETENTION_DAYS: 7,
    YOUTUBE_REQUEST_TIMEOUT_MS: 3_000,
  },
  log: { warn: () => undefined },
} as never, entry, {
  withVideoCacheLock: async (run) => {
    cacheCallOrder.push("lock:start");
    const value = await run({} as never);
    cacheCallOrder.push("lock:end");
    return value;
  },
}, {
  persistVideo: async (_input, options) => {
    cacheCallOrder.push("persist");
    persistedOptions = options;
    return { status: "cached", mediaUrl: "https://media.example/adhd/video-1.mp4", evictedVideoIds: ["old-video"] };
  },
  resolveMedia: async () => ({ status: "fallback", reason: "unused" }),
  maintenance: {
    fallbackVideos: async (ids) => { cacheCallOrder.push(`fallback:${ids.join(",")}`); },
    restoreCachedVideo: async (videoId, mediaUrl) => { cacheCallOrder.push(`restore:${videoId}:${mediaUrl}`); },
  },
});
assert.deepEqual(cachedMedia, {
  mediaMode: "vps",
  mediaUrl: "https://media.example/adhd/video-1.mp4",
  lastError: null,
});
assert.deepEqual(cacheCallOrder, [
  "lock:start",
  "persist",
  "fallback:old-video",
  "restore:video-1:https://media.example/adhd/video-1.mp4",
  "lock:end",
]);
const {
  mediaResolver: _persistedMediaResolver,
  adaptiveMediaResolver: persistedAdaptiveMediaResolver,
  onAdaptiveFallback: persistedOnAdaptiveFallback,
  ...persistedBaseOptions
} = persistedOptions ?? {};
assert.equal(typeof persistedAdaptiveMediaResolver, "function");
assert.equal(typeof persistedOnAdaptiveFallback, "function");
assert.deepEqual(persistedBaseOptions, {
  directory: "C:\\adhd-videos",
  publicBaseUrl: "https://media.example/adhd/",
  timeoutMs: 3_000,
  minFreeBytes: 1_000,
  cacheMaxBytes: 2_000,
  retentionDays: 7,
});

// 本番の Watcher 経路（resolveYouTubeVideoMedia をそのまま渡す場合）でも 720p 解決が有効であること
let watcherProdAdaptiveResolver: unknown;
const { resolveYouTubeVideoMedia } = await import("../youtube/youtubeVideoMedia.js");
await cacheYouTubeWatcherVideo({
  config: {
    BOT_PROFILE: "production",
    ADHD_VIDEO_FILES_DIR: "C:\\adhd-videos",
    ADHD_VIDEO_PUBLIC_BASE_URL: "https://media.example/adhd/",
    YOUTUBE_REQUEST_TIMEOUT_MS: 3_000,
    ADHD_VIDEO_MIN_FREE_BYTES: 1_000,
    ADHD_VIDEO_CACHE_MAX_BYTES: 2_000,
    ADHD_VIDEO_RETENTION_DAYS: 7,
  },
  log: { warn: () => undefined },
} as never, entry, {
  withVideoCacheLock: async (run) => await run({} as never),
}, {
  mediaResolver: resolveYouTubeVideoMedia,
  persistVideo: async (_input, options) => {
    watcherProdAdaptiveResolver = options.adaptiveMediaResolver;
    return { status: "cached", mediaUrl: "https://media.example/adhd/video-1.mp4", evictedVideoIds: [] };
  },
  maintenance: {
    fallbackVideos: async () => undefined,
    restoreCachedVideo: async () => undefined,
  },
});
assert.equal(typeof watcherProdAdaptiveResolver, "function");

const referenceFallbackComponents = [{
  type: ComponentType.Container,
  components: [{
    type: ComponentType.Section,
    components: [{ type: ComponentType.TextDisplay, content: "本文" }],
    accessory: { type: ComponentType.Thumbnail, media: { url: entry.thumbnailUrl } },
  }, {
    type: ComponentType.MediaGallery,
    items: [{ media: { url: "https://media.example/adhd/video-1.mp4" } }],
  }, {
    type: ComponentType.ActionRow,
    components: [{ type: ComponentType.Button, style: 5, label: "YouTubeで開く", url: entry.videoUrl }],
  }],
}];
let referenceFallbackEdit: unknown;
let referenceFallbackUpserts = 0;
const referenceFallbackMedia = await saveYouTubeWatcherVideoCacheReference({
  config: { YOUTUBE_REQUEST_TIMEOUT_MS: 1_000 },
  log: { warn: () => undefined },
} as never, {
  withVideoCacheLock: async <T>(run: () => Promise<T>): Promise<T> => run(),
  upsertVideoCacheReference: async () => { referenceFallbackUpserts += 1; if (referenceFallbackUpserts === 1) throw new Error("database unavailable"); },
  updateVideoCacheReferenceMedia: async () => undefined,
} as never, { guildId: "guild-1", id: "channel-1" } as never, entry, {
  message: {
    id: "message-1",
    components: referenceFallbackComponents.map((component) => ({ toJSON: () => component })),
    edit: async (payload: unknown) => { referenceFallbackEdit = payload; },
  } as never,
  media: { mediaMode: "vps", mediaUrl: "https://media.example/adhd/video-1.mp4", lastError: null },
}, {
  resolveMedia: async () => ({ status: "ok", mediaUrl: "https://rr.example.googlevideo.com/video.mp4" }),
});
const referenceFallbackJson = JSON.stringify(referenceFallbackEdit);
assert.equal(referenceFallbackJson.includes("rr.example.googlevideo.com/video.mp4"), true);
assert.equal(referenceFallbackJson.includes("media.example/adhd/video-1.mp4"), false);
assert.equal(referenceFallbackJson.includes("i.ytimg.com"), true);
assert.equal(referenceFallbackJson.includes('"type":11'), true);
assert.equal(referenceFallbackUpserts, 2);
assert.deepEqual(referenceFallbackMedia, {
  mediaMode: "google",
  mediaUrl: "https://rr.example.googlevideo.com/video.mp4",
  lastError: "reference_save_error",
});

// 1件の送信失敗後も同じ購読の後続動画と次の購読が処理され、最終エラーが購読ごとに記録される。
{
  const subscriptions = [
    {
      id: "sub-fail-first",
      guild_id: "guild-1",
      youtube_channel_id: "channel-fail-first",
      source_url: "https://www.youtube.com/channel/channel-fail-first",
      discord_channel_id: "discord-fail-first",
      enabled: true,
      last_error: null as string | null,
      updated_at: new Date("2026-08-01T00:00:00Z"),
    },
    {
      id: "sub-after-fail",
      guild_id: "guild-1",
      youtube_channel_id: "channel-after-fail",
      source_url: "https://www.youtube.com/channel/channel-after-fail",
      discord_channel_id: "discord-after-fail",
      enabled: true,
      last_error: null as string | null,
      updated_at: new Date("2026-08-01T00:00:00Z"),
    },
  ];
  const saves: Array<{ subscriptionId: string; videoId: string; status: string }> = [];
  const lastErrors = new Map<string, string | null>();
  const sentVideoIds: string[] = [];
  let unlocks = 0;
  let releases = 0;

  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes("pg_try_advisory_lock")) {
      return { rows: [{ locked: true }] };
    }
    if (sql.includes("pg_advisory_unlock")) {
      unlocks += 1;
      return { rows: [{ unlocked: true }] };
    }
    if (sql.includes("SELECT * FROM youtube_watch_subscriptions")) {
      return { rows: subscriptions };
    }
    if (sql.includes("FROM youtube_watch_posts WHERE subscription_id = ANY($1::text[])")) {
      return { rows: [] };
    }
    if (sql.startsWith("INSERT INTO youtube_watch_posts")) {
      saves.push({
        subscriptionId: params[0] as string,
        videoId: params[1] as string,
        status: params[8] as string,
      });
      return { rows: [] };
    }
    if (sql.startsWith("UPDATE youtube_watch_subscriptions SET last_error")) {
      lastErrors.set(params[1] as string, params[0] as string | null);
      return { rows: [] };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const scanCtx = {
    config: {
      BOT_PROFILE: "debug",
      GUILD_ID: "guild-1",
      YOUTUBE_REQUEST_TIMEOUT_MS: 1_000,
      ADHD_RSS_REQUEST_TIMEOUT_MS: 1_000,
    },
    mainPgPool: {
      connect: async () => ({
        query,
        release: () => {
          releases += 1;
        },
      }),
    },
    log: { warn: () => undefined },
    client: {
      channels: {
        fetch: async (id: string) => ({
          id,
          guildId: "guild-1",
          isTextBased: () => true,
          isDMBased: () => false,
          isSendable: () => true,
          isThread: () => false,
        }),
      },
    },
    translateYouTubeWatcherPreview: async () => ({ translations: {} }),
  } as unknown as Parameters<typeof scanYouTubeWatcher>[0];

  const makeVideo = (videoId: string, publishedAt: string): YouTubeFeedEntry => ({
    ...entry,
    videoId,
    publishedAt,
    videoUrl: `https://www.youtube.com/watch?v=${videoId}`,
  });

  await scanYouTubeWatcher(scanCtx, {
    fetchFeed: async (channelId: string) => ({
      ok: true as const,
      entries: channelId === "channel-fail-first"
        ? [
          makeVideo("video-fail", "2026-08-01T01:00:00.000Z"),
          makeVideo("video-ok", "2026-08-01T02:00:00.000Z"),
        ]
        : [makeVideo("video-next-sub", "2026-08-01T03:00:00.000Z")],
    }),
    fetchFallback: async () => ({ ok: false as const, error: "unused" }),
    isPlayable: async () => true,
    sendNotification: (async (_ctx: unknown, _target: unknown, video: YouTubeFeedEntry) => {
      if (video.videoId === "video-fail") {
        throw new Error("Discord send failed");
      }
      sentVideoIds.push(video.videoId);
      return { message: { id: `message-${video.videoId}` } };
    }) as unknown as NonNullable<Parameters<typeof scanYouTubeWatcher>[1]>["sendNotification"],
    now: () => Date.parse("2026-08-02T00:00:00Z"),
  });

  assert.deepEqual(sentVideoIds, ["video-ok", "video-next-sub"]);
  assert.deepEqual(
    saves.map((save) => `${save.subscriptionId}:${save.videoId}:${save.status}`),
    [
      "sub-fail-first:video-fail:deferred",
      "sub-fail-first:video-fail:pending",
      "sub-fail-first:video-fail:failed",
      "sub-fail-first:video-ok:deferred",
      "sub-fail-first:video-ok:pending",
      "sub-fail-first:video-ok:sent",
      "sub-after-fail:video-next-sub:deferred",
      "sub-after-fail:video-next-sub:pending",
      "sub-after-fail:video-next-sub:sent",
    ],
  );
  assert.equal(lastErrors.get("sub-fail-first"), "Discord send failed");
  assert.equal(lastErrors.get("sub-after-fail"), null);
  assert.equal(unlocks, 1);
  assert.equal(releases, 1);
}

// スキャン途中で例外が起きてもロックを解放して接続を返し、未取得時は解放しない。
{
  let unlocksOnError = 0;
  let releasesOnError = 0;
  const errorCtx = {
    config: {
      BOT_PROFILE: "debug",
      GUILD_ID: "guild-1",
      YOUTUBE_REQUEST_TIMEOUT_MS: 1_000,
      ADHD_RSS_REQUEST_TIMEOUT_MS: 1_000,
    },
    mainPgPool: {
      connect: async () => ({
        query: async (sql: string) => {
          if (sql.includes("pg_try_advisory_lock")) {
            return { rows: [{ locked: true }] };
          }
          if (sql.includes("pg_advisory_unlock")) {
            unlocksOnError += 1;
            return { rows: [{ unlocked: true }] };
          }
          throw new Error("db query failed");
        },
        release: () => {
          releasesOnError += 1;
        },
      }),
    },
    log: { warn: () => undefined },
    client: {},
    translateYouTubeWatcherPreview: async () => ({ translations: {} }),
  } as unknown as Parameters<typeof scanYouTubeWatcher>[0];

  await assert.rejects(() => scanYouTubeWatcher(errorCtx), /db query failed/);
  assert.equal(unlocksOnError, 1);
  assert.equal(releasesOnError, 1);

  let unlocksWhenNotLocked = 0;
  let releasesWhenNotLocked = 0;
  const notLockedCtx = {
    config: {
      BOT_PROFILE: "debug",
      GUILD_ID: "guild-1",
      YOUTUBE_REQUEST_TIMEOUT_MS: 1_000,
      ADHD_RSS_REQUEST_TIMEOUT_MS: 1_000,
    },
    mainPgPool: {
      connect: async () => ({
        query: async (sql: string) => {
          if (sql.includes("pg_try_advisory_lock")) {
            return { rows: [{ locked: false }] };
          }
          if (sql.includes("pg_advisory_unlock")) {
            unlocksWhenNotLocked += 1;
            return { rows: [{ unlocked: true }] };
          }
          throw new Error(`Unexpected query: ${sql}`);
        },
        release: () => {
          releasesWhenNotLocked += 1;
        },
      }),
    },
    log: { warn: () => undefined },
    client: {},
    translateYouTubeWatcherPreview: async () => ({ translations: {} }),
  } as unknown as Parameters<typeof scanYouTubeWatcher>[0];

  await scanYouTubeWatcher(notLockedCtx);
  assert.equal(unlocksWhenNotLocked, 0);
  assert.equal(releasesWhenNotLocked, 1);
}
