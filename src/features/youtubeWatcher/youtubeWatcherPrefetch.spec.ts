import assert from "node:assert/strict";
import test from "node:test";
import type { YouTubeFeedEntry } from "./youtubeRss.js";
import { scanYouTubeWatcher, YOUTUBE_WATCHER_PREFETCH_CONCURRENCY } from "./youtubeWatcherWatcher.js";

type SubscriptionFixture = {
  id: string;
  youtubeChannelId: string;
  discordChannelId: string;
};

type PostFixture = {
  subscriptionId: string;
  videoId: string;
  status: "sent" | "failed" | "deferred" | "pending";
  publishedAt?: string;
};

type FeedResult = { ok: true; entries: YouTubeFeedEntry[] } | { ok: false; error: string };
type FallbackResult =
  | { ok: true; channelTitle: string; videos: Array<{ videoId: string; title: string; publishedText?: string; thumbnailUrl?: string }> }
  | { ok: false; error: string };

type HarnessOptions = {
  subscriptions: SubscriptionFixture[];
  posts?: PostFixture[];
  fetchFeed: (channelId: string) => Promise<FeedResult>;
  fetchFallback?: (channelId: string) => Promise<FallbackResult>;
  fetchChannel?: (id: string) => Promise<unknown>;
  now?: () => number;
};

function makeEntry(videoId: string, publishedAt: string): YouTubeFeedEntry {
  return {
    videoId,
    title: `title-${videoId}`,
    channelTitle: "channel",
    publishedAt,
    videoUrl: `https://www.youtube.com/watch?v=${videoId}`,
    thumbnailUrl: null,
  };
}

function makeVideo(videoId: string, publishedText: string) {
  return {
    videoId,
    title: `title-${videoId}`,
    publishedText,
    thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hq720.jpg`,
  };
}

function makeChannel(id: string) {
  return {
    id,
    guildId: "guild-1",
    isTextBased: () => true,
    isDMBased: () => false,
    isSendable: () => true,
    isThread: () => false,
  };
}

function createHarness(options: HarnessOptions) {
  const notifications: string[] = [];
  const errorUpdates: Array<{ subscriptionId: string; error: string | null }> = [];
  const warnings: Array<{ obj: unknown; message: string | undefined }> = [];
  const postRows = (options.posts ?? []).map((post) => ({
    subscription_id: post.subscriptionId,
    video_id: post.videoId,
    title: `title-${post.videoId}`,
    channel_title: "channel",
    published_at: post.publishedAt ?? "2026-12-24T00:00:00.000Z",
    video_url: `https://www.youtube.com/watch?v=${post.videoId}`,
    thumbnail_url: null,
    status: post.status,
    created_at: new Date("2026-12-24T00:05:00.000Z"),
  }));
  const subscriptionRows = options.subscriptions.map((subscription) => ({
    id: subscription.id,
    guild_id: "guild-1",
    youtube_channel_id: subscription.youtubeChannelId,
    source_url: `https://www.youtube.com/channel/${subscription.youtubeChannelId}`,
    discord_channel_id: subscription.discordChannelId,
    enabled: true,
    last_error: null as string | null,
    updated_at: new Date("2026-12-01T00:00:00.000Z"),
  }));
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
    if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }] };
    if (sql.includes("SELECT * FROM youtube_watch_subscriptions")) return { rows: subscriptionRows };
    if (sql.includes("FROM youtube_watch_posts WHERE subscription_id = ANY($1::text[])")) {
      const subscriptionIds = params[0] as string[];
      return {
        rows: postRows
          .filter((row) => subscriptionIds.includes(row.subscription_id))
          .sort((a, b) => a.subscription_id.localeCompare(b.subscription_id)
            || new Date(a.published_at).getTime() - new Date(b.published_at).getTime()),
      };
    }
    if (sql.startsWith("INSERT INTO youtube_watch_posts")) return { rows: [] };
    if (sql.startsWith("UPDATE youtube_watch_subscriptions SET last_error")) {
      errorUpdates.push({ subscriptionId: params[1] as string, error: params[0] as string | null });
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
    log: {
      warn: (obj: unknown, message?: string) => {
        warnings.push({ obj, message });
      },
    },
    client: {
      channels: {
        fetch: async (id: string) => {
          if (options.fetchChannel) {
            return options.fetchChannel(id);
          }
          return makeChannel(id);
        },
      },
    },
  };
  const deps = {
    fetchFeed: options.fetchFeed,
    fetchFallback: options.fetchFallback ?? (async () => ({ ok: false as const, error: "fallback unavailable" })),
    isPlayable: async () => true,
    sendNotification: async (_ctx: unknown, target: { id: string }, video: YouTubeFeedEntry) => {
      notifications.push(`${target.id}:${video.videoId}`);
      return { message: { id: `message-${video.videoId}` } } as never;
    },
    now: options.now ?? (() => Date.parse("2026-12-25T00:00:00.000Z")),
  };
  return { ctx, deps, notifications, errorUpdates, warnings };
}

async function waitForBarrier(barrier: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      barrier,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("feeds did not start in parallel")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

test("scanYouTubeWatcher prefetches feeds in parallel and keeps subscription notification order", async () => {
  const subscriptions = [1, 2, 3, 4].map((index) => ({
    id: `parallel-sub-${index}`,
    youtubeChannelId: `parallel-channel-${index}`,
    discordChannelId: `parallel-discord-${index}`,
  }));
  let started = 0;
  let releaseBarrier!: () => void;
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  const fetchFeed = async (channelId: string) => {
    started += 1;
    if (started === subscriptions.length) {
      releaseBarrier();
    }
    await waitForBarrier(barrier, 500);
    const index = channelId.slice("parallel-channel-".length);
    return { ok: true as const, entries: [makeEntry(`parallel-video-${index}`, "2026-12-25T00:00:00.000Z")] };
  };
  const harness = createHarness({ subscriptions, fetchFeed });

  await scanYouTubeWatcher(harness.ctx as never, harness.deps);

  assert.equal(started, subscriptions.length);
  assert.deepEqual(harness.notifications, [
    "parallel-discord-1:parallel-video-1",
    "parallel-discord-2:parallel-video-2",
    "parallel-discord-3:parallel-video-3",
    "parallel-discord-4:parallel-video-4",
  ]);
});

test("scanYouTubeWatcher limits concurrent feed prefetches", async () => {
  const subscriptions = Array.from({ length: 20 }, (_, index) => ({
    id: `limit-sub-${index}`,
    youtubeChannelId: `limit-channel-${index}`,
    discordChannelId: `limit-discord-${index}`,
  }));
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const fetchFeed = async () => {
    calls += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return { ok: true as const, entries: [] };
  };
  const harness = createHarness({ subscriptions, fetchFeed });

  await scanYouTubeWatcher(harness.ctx as never, harness.deps);

  assert.equal(calls, 20);
  assert.equal(maxActive, YOUTUBE_WATCHER_PREFETCH_CONCURRENCY);
  assert.ok(maxActive <= YOUTUBE_WATCHER_PREFETCH_CONCURRENCY);
});

test("scanYouTubeWatcher fetches a shared YouTube channel once and keeps each subscription's history", async () => {
  const subscriptions = [
    { id: "dedupe-sub-1", youtubeChannelId: "dedupe-channel", discordChannelId: "dedupe-discord-1" },
    { id: "dedupe-sub-2", youtubeChannelId: "dedupe-channel", discordChannelId: "dedupe-discord-2" },
  ];
  const posts = [{
    subscriptionId: "dedupe-sub-1",
    videoId: "dedupe-v1",
    status: "sent" as const,
    publishedAt: "2026-12-24T00:00:00.000Z",
  }];
  let feedCalls = 0;
  const fetchFeed = async () => {
    feedCalls += 1;
    return {
      ok: true as const,
      entries: [
        makeEntry("dedupe-v1", "2026-12-24T00:00:00.000Z"),
        makeEntry("dedupe-v2", "2026-12-25T00:00:00.000Z"),
      ],
    };
  };
  const harness = createHarness({ subscriptions, posts, fetchFeed });

  await scanYouTubeWatcher(harness.ctx as never, harness.deps);

  assert.equal(feedCalls, 1);
  assert.deepEqual(harness.notifications, [
    "dedupe-discord-1:dedupe-v2",
    "dedupe-discord-2:dedupe-v1",
    "dedupe-discord-2:dedupe-v2",
  ]);
});

test("scanYouTubeWatcher shares one fallback fetch for duplicate subscriptions of the same channel", async () => {
  const subscriptions = [
    { id: "fallback-dedupe-sub-1", youtubeChannelId: "fallback-dedupe-channel", discordChannelId: "fallback-dedupe-discord-1" },
    { id: "fallback-dedupe-sub-2", youtubeChannelId: "fallback-dedupe-channel", discordChannelId: "fallback-dedupe-discord-2" },
  ];
  const posts = [
    { subscriptionId: "fallback-dedupe-sub-1", videoId: "fallback-old", status: "sent" as const, publishedAt: "2026-12-23T00:00:00.000Z" },
    { subscriptionId: "fallback-dedupe-sub-2", videoId: "fallback-new1", status: "sent" as const, publishedAt: "2026-12-24T00:00:00.000Z" },
  ];
  let feedCalls = 0;
  let fallbackCalls = 0;
  const fetchFeed = async () => {
    feedCalls += 1;
    return { ok: false as const, error: "RSSの取得に失敗しました。(HTTP 404)" };
  };
  const fetchFallback = async () => {
    fallbackCalls += 1;
    return {
      ok: true as const,
      channelTitle: "channel",
      videos: [
        makeVideo("fallback-new2", "1 hour ago"),
        makeVideo("fallback-new1", "3 hours ago"),
        makeVideo("fallback-old", "1 day ago"),
      ],
    };
  };
  const harness = createHarness({
    subscriptions,
    posts,
    fetchFeed,
    fetchFallback,
    now: () => Date.parse("2026-12-25T00:00:00Z"),
  });

  await scanYouTubeWatcher(harness.ctx as never, harness.deps);

  assert.equal(feedCalls, 1);
  assert.equal(fallbackCalls, 1);
  assert.deepEqual(harness.notifications, [
    "fallback-dedupe-discord-1:fallback-new1",
    "fallback-dedupe-discord-1:fallback-new2",
    "fallback-dedupe-discord-2:fallback-new2",
  ]);
  assert.equal(
    harness.warnings.filter((warning) => warning.message === "youtube watcher RSS failed; used fallback").length,
    1,
  );
});

test("scanYouTubeWatcher keeps processing other subscriptions when one RSS feed times out", async () => {
  const subscriptions = [
    { id: "timeout-sub-1", youtubeChannelId: "timeout-channel-1", discordChannelId: "timeout-discord-1" },
    { id: "timeout-sub-2", youtubeChannelId: "timeout-channel-2", discordChannelId: "timeout-discord-2" },
    { id: "timeout-sub-3", youtubeChannelId: "timeout-channel-3", discordChannelId: "timeout-discord-3" },
  ];
  const feedCalls: string[] = [];
  const fetchFeed = async (channelId: string) => {
    feedCalls.push(channelId);
    if (channelId === "timeout-channel-2") {
      return { ok: false as const, error: "RSSの取得がタイムアウトしました。" };
    }
    const index = channelId.slice("timeout-channel-".length);
    return { ok: true as const, entries: [makeEntry(`timeout-video-${index}`, "2026-12-25T00:00:00.000Z")] };
  };
  const fetchFallback = async () => ({ ok: false as const, error: "代替手段での取得がタイムアウトしました。" });
  const harness = createHarness({ subscriptions, fetchFeed, fetchFallback });

  await scanYouTubeWatcher(harness.ctx as never, harness.deps);

  assert.deepEqual(feedCalls.sort(), ["timeout-channel-1", "timeout-channel-2", "timeout-channel-3"]);
  assert.deepEqual(harness.notifications, [
    "timeout-discord-1:timeout-video-1",
    "timeout-discord-3:timeout-video-3",
  ]);
  assert.deepEqual(harness.errorUpdates, [
    { subscriptionId: "timeout-sub-1", error: null },
    {
      subscriptionId: "timeout-sub-2",
      error: "RSSの取得がタイムアウトしました。 / 代替手段での取得がタイムアウトしました。",
    },
    { subscriptionId: "timeout-sub-3", error: null },
  ]);
  assert.ok(harness.warnings.some((warning) =>
    warning.message === "youtube watcher RSS scan failed"
    && (warning.obj as { subscriptionId?: string }).subscriptionId === "timeout-sub-2"));
});

test("scanYouTubeWatcher keeps processing other subscriptions when one target channel fetch fails", async () => {
  const subscriptions = [
    { id: "target-sub-1", youtubeChannelId: "target-channel-1", discordChannelId: "target-discord-1" },
    { id: "target-sub-2", youtubeChannelId: "target-channel-2", discordChannelId: "target-discord-2" },
    { id: "target-sub-3", youtubeChannelId: "target-channel-3", discordChannelId: "target-discord-3" },
  ];
  const fetchFeed = async (channelId: string) => {
    const index = channelId.slice("target-channel-".length);
    return { ok: true as const, entries: [makeEntry(`target-video-${index}`, "2026-12-25T00:00:00.000Z")] };
  };
  const fetchChannel = async (id: string) => {
    if (id === "target-discord-2") {
      throw new Error("Discord unavailable");
    }
    return makeChannel(id);
  };
  const harness = createHarness({ subscriptions, fetchFeed, fetchChannel });

  await scanYouTubeWatcher(harness.ctx as never, harness.deps);

  assert.deepEqual(harness.notifications, [
    "target-discord-1:target-video-1",
    "target-discord-3:target-video-3",
  ]);
  assert.deepEqual(harness.errorUpdates, [
    { subscriptionId: "target-sub-1", error: null },
    { subscriptionId: "target-sub-2", error: "通知先チャンネルまたはスレッドへ送信できません。" },
    { subscriptionId: "target-sub-3", error: null },
  ]);
  assert.ok(harness.warnings.some((warning) =>
    warning.message === "youtube watcher target is unavailable"
    && (warning.obj as { subscriptionId?: string }).subscriptionId === "target-sub-2"));
});
