import assert from "node:assert/strict";
import test from "node:test";
import {
  ensurePostgresYouTubeWatcherSchema,
  migratePostgresYouTubeWatcherDurableMedia,
  PostgresYouTubeWatcherRepository,
  toUnnotifiedEntries,
} from "./youtubeWatcherRepository.js";

test("toUnnotifiedEntries includes entries without a sent notification and orders oldest first", () => {
  const entries = [
    { videoId: "new", publishedAt: "2026-07-13T01:00:00.000Z" },
    { videoId: "old", publishedAt: "2026-07-13T00:00:00.000Z" },
  ];
  assert.deepEqual(toUnnotifiedEntries(entries, new Set(["new"])), [entries[1]]);
});

test("YouTube watcher schema and migration add durable media repair columns", async () => {
  const queries: string[] = [];
  const pool = {
    query: async (sql: string) => {
      queries.push(sql.replace(/\s+/g, " ").trim());
      return { rows: [], rowCount: 0 };
    },
  };
  await ensurePostgresYouTubeWatcherSchema(pool as never);
  await migratePostgresYouTubeWatcherDurableMedia(pool as never);
  const sql = queries.join("\n");
  assert.match(sql, /durable_media_url text/);
  assert.match(sql, /media_finalized_at timestamptz/);
  assert.match(sql, /ALTER TABLE youtube_watch_posts ADD COLUMN IF NOT EXISTS durable_media_url text/);
  assert.match(sql, /ALTER TABLE youtube_watch_posts ADD COLUMN IF NOT EXISTS media_finalized_at timestamptz/);
});

test("loadSubscriptionPostState separates posts into history and retryable lists with one query", async () => {
  const calls: Array<{ sql: string; params: unknown[] | undefined }> = [];
  const postRow = (
    videoId: string,
    status: string,
    hour: number,
    thumbnailUrl: string | null = null,
  ) => ({
    video_id: videoId,
    title: `title-${videoId}`,
    channel_title: "チャンネル",
    published_at: new Date(`2026-10-18T0${hour}:00:00Z`),
    video_url: `https://www.youtube.com/watch?v=${videoId}`,
    thumbnail_url: thumbnailUrl,
    status,
    created_at: new Date(`2026-10-18T0${hour}:05:00Z`),
  });
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
      return {
        rows: [
          postRow("sent-1", "sent", 0),
          postRow("failed-old", "failed", 1),
          postRow("pending-1", "pending", 2),
          postRow(
            "deferred-1",
            "deferred",
            3,
            "https://i.ytimg.com/vi/deferred-1/hqdefault.jpg",
          ),
          postRow("failed-new", "failed", 4),
        ],
        rowCount: 5,
      };
    },
  };
  const repo = new PostgresYouTubeWatcherRepository(pool as never);
  const state = await repo.loadSubscriptionPostState("subscription-1");

  // 送信中（pending）は二重送信を避けるため通知済みとして扱う
  assert.deepEqual([...state.history.sent].sort(), ["pending-1", "sent-1"]);
  assert.deepEqual([...state.history.failed].sort(), ["failed-new", "failed-old"]);
  assert.deepEqual(
    state.retryablePosts.map((post) => post.videoId),
    ["failed-old", "deferred-1", "failed-new"],
  );
  assert.deepEqual(state.retryablePosts[1], {
    videoId: "deferred-1",
    title: "title-deferred-1",
    channelTitle: "チャンネル",
    publishedAt: "2026-10-18T03:00:00.000Z",
    videoUrl: "https://www.youtube.com/watch?v=deferred-1",
    thumbnailUrl: "https://i.ytimg.com/vi/deferred-1/hqdefault.jpg",
    createdAt: "2026-10-18T03:05:00.000Z",
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.sql, /^SELECT video_id, title, channel_title/);
  assert.match(calls[0]!.sql, /status, created_at FROM youtube_watch_posts/);
  assert.match(calls[0]!.sql, /WHERE subscription_id = \$1 ORDER BY published_at ASC$/);
  assert.doesNotMatch(calls[0]!.sql, /status IN/);
  assert.deepEqual(calls[0]!.params, ["subscription-1"]);

  // 再試行対象の投稿は、RSS から消えた後もフィードの内容を保って保存できる
  await repo.savePost("subscription-1", state.retryablePosts[1]!, { status: "deferred" });
  assert.equal(calls[1]!.params?.[8], "deferred");
});

test("repository lists pending video cache reference recovery candidates with their Discord routing data", async () => {
  const calls: Array<{ sql: string; params: unknown[] | undefined }> = [];
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
      return { rows: [{
        subscription_id: "subscription-1",
        guild_id: "guild-1",
        discord_channel_id: "channel-1",
        discord_message_id: "message-1",
        video_id: "video-1",
        title: "Video title",
        channel_title: "Channel title",
        published_at: new Date("2026-08-10T00:00:00Z"),
        video_url: "https://www.youtube.com/watch?v=video-1",
        thumbnail_url: "https://i.ytimg.com/vi/video-1/hqdefault.jpg",
      }], rowCount: 1 };
    },
  };
  const repo = new PostgresYouTubeWatcherRepository(pool as never);
  assert.deepEqual(await repo.listVideoCacheReferenceRecoveryCandidates(10), [{
    subscriptionId: "subscription-1",
    guildId: "guild-1",
    discordChannelId: "channel-1",
    discordMessageId: "message-1",
    entry: {
      videoId: "video-1",
      title: "Video title",
      channelTitle: "Channel title",
      publishedAt: "2026-08-10T00:00:00.000Z",
      videoUrl: "https://www.youtube.com/watch?v=video-1",
      thumbnailUrl: "https://i.ytimg.com/vi/video-1/hqdefault.jpg",
    },
  }]);
  assert.match(calls[0]!.sql, /p\.status = 'pending' AND p\.discord_message_id IS NOT NULL AND p\.error_message = 'youtube_video_cache_reference_recovery_pending'/);
  assert.deepEqual(calls[0]!.params, [10]);
});
