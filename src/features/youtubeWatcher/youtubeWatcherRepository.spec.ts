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

test("loadSubscriptionPostStates batches all subscriptions into one query and orders retryable posts oldest first", async () => {
  const calls: Array<{ sql: string; params: unknown[] | undefined }> = [];
  const postRow = (
    subscriptionId: string,
    videoId: string,
    status: string,
    hour: number,
    thumbnailUrl: string | null = null,
  ) => ({
    subscription_id: subscriptionId,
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
          postRow("subscription-a", "sent-1", "sent", 0),
          postRow("subscription-a", "failed-old", "failed", 1),
          postRow("subscription-a", "pending-1", "pending", 2),
          postRow(
            "subscription-a",
            "deferred-1",
            "deferred",
            3,
            "https://i.ytimg.com/vi/deferred-1/hqdefault.jpg",
          ),
          postRow("subscription-a", "failed-new", "failed", 4),
          postRow("subscription-b", "b-deferred-old", "deferred", 0),
          postRow("subscription-b", "b-failed", "failed", 1),
          postRow("subscription-b", "b-deferred-new", "deferred", 2),
        ],
        rowCount: 8,
      };
    },
  };
  const repo = new PostgresYouTubeWatcherRepository(pool as never);
  const states = await repo.loadSubscriptionPostStates([
    "subscription-a",
    "subscription-b",
    "subscription-empty",
  ]);

  assert.equal(calls.length, 1);
  assert.equal(
    calls[0]!.sql,
    "SELECT subscription_id, video_id, title, channel_title, published_at, video_url, thumbnail_url, status, created_at FROM youtube_watch_posts WHERE subscription_id = ANY($1::text[]) ORDER BY subscription_id ASC, published_at ASC",
  );
  assert.deepEqual(calls[0]!.params, [["subscription-a", "subscription-b", "subscription-empty"]]);

  const stateA = states.get("subscription-a")!;
  // 送信中（pending）は二重送信を避けるため通知済みとして扱う
  assert.deepEqual([...stateA.history.sent].sort(), ["pending-1", "sent-1"]);
  assert.deepEqual([...stateA.history.failed].sort(), ["failed-new", "failed-old"]);
  assert.deepEqual(
    stateA.retryablePosts.map((post) => post.videoId),
    ["failed-old", "deferred-1", "failed-new"],
  );
  assert.deepEqual(stateA.retryablePosts[1], {
    videoId: "deferred-1",
    title: "title-deferred-1",
    channelTitle: "チャンネル",
    publishedAt: "2026-10-18T03:00:00.000Z",
    videoUrl: "https://www.youtube.com/watch?v=deferred-1",
    thumbnailUrl: "https://i.ytimg.com/vi/deferred-1/hqdefault.jpg",
    createdAt: "2026-10-18T03:05:00.000Z",
  });

  const stateB = states.get("subscription-b")!;
  assert.equal(stateB.history.sent.size, 0);
  assert.deepEqual([...stateB.history.failed], ["b-failed"]);
  assert.deepEqual(
    stateB.retryablePosts.map((post) => post.videoId),
    ["b-deferred-old", "b-failed", "b-deferred-new"],
  );

  // 投稿が0件の購読にも空の状態を返す
  assert.equal(states.size, 3);
  const emptyState = states.get("subscription-empty")!;
  assert.equal(emptyState.history.sent.size, 0);
  assert.equal(emptyState.history.failed.size, 0);
  assert.deepEqual(emptyState.retryablePosts, []);

  // 再試行対象の投稿は、RSS から消えた後もフィードの内容を保って保存できる
  await repo.savePost("subscription-a", stateA.retryablePosts[1]!, { status: "deferred" });
  assert.equal(calls[1]!.params?.[8], "deferred");
});

test("loadSubscriptionPostStates returns an empty map without querying when there are no subscriptions", async () => {
  const calls: string[] = [];
  const pool = {
    query: async (sql: string) => {
      calls.push(sql);
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const repo = new PostgresYouTubeWatcherRepository(pool as never);

  const states = await repo.loadSubscriptionPostStates([]);

  assert.equal(states.size, 0);
  assert.equal(calls.length, 0);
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
