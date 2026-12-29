import type { Client, GuildTextBasedChannel } from "discord.js";
import type { PoolClient } from "pg";
import type { CoreDeps } from "../../core/deps.js";
import { fetchYouTubeChannelFeed, type YouTubeFeedEntry } from "./youtubeRss.js";
import {
  fetchYouTubeChannelVideos,
  isYouTubeVideoPubliclyPlayable,
  resolveYouTubeWatcherEntries,
  type YouTubeChannelVideosResult,
  type YouTubeFeedResult,
} from "./youtubeWatcherFallback.js";
import type {
  YouTubeWatcherRetryablePost,
  YouTubeWatcherSubscriptionPostState,
  YouTubeWatchSubscription,
} from "./youtubeWatcherRepository.js";

const STALE_DEFERRED_POST_AGE_MS = 24 * 60 * 60 * 1000;
const STALE_DEFERRED_RECHECK_INTERVAL_MS = 10 * 60 * 1000;
// 購読ごとの RSS・代替手段・通知先チャンネルの先読みを同時に走らせる上限。
// YouTube と Discord へのアクセスが一斉に集中しないよう、少なめに抑える。
export const YOUTUBE_WATCHER_PREFETCH_CONCURRENCY = 8;
// 24時間を超えて保留中の動画について、まだ非公開だと確認できた時刻。
// メモリだけに持ち、再起動後はすぐ再確認する。
const staleDeferredLastCheckedAt = new Map<string, number>();

export type YouTubeWatcherFeedResult = Awaited<ReturnType<typeof resolveYouTubeWatcherEntries>>;
export type PrefetchedFeed =
  | { ok: true; feed: YouTubeWatcherFeedResult }
  | { ok: false; error: unknown };
export type PrefetchedTarget =
  | { ok: true; target: GuildTextBasedChannel | null }
  | { ok: false; error: unknown };

export type PrefetchedSubscriptions = {
  feeds: Map<string, PrefetchedFeed>;
  targets: Map<string, PrefetchedTarget>;
};

type PrefetchContext = Pick<CoreDeps, "config" | "client">;
type PrefetchDeps = {
  fetchFeed?: typeof fetchYouTubeChannelFeed;
  fetchFallback?: typeof fetchYouTubeChannelVideos;
};

// 保留動画ごとの再確認時刻キーを組み立てる。
export function staleDeferredKey(subscriptionId: string, videoId: string): string {
  return `${subscriptionId}:${videoId}`;
}

// 保存済みの動画情報が、今回取得した内容と同じかを判定する。
export function hasSamePostContent(stored: YouTubeFeedEntry, entry: YouTubeFeedEntry): boolean {
  return stored.title === entry.title
    && stored.channelTitle === entry.channelTitle
    && stored.publishedAt === entry.publishedAt
    && stored.videoUrl === entry.videoUrl
    && stored.thumbnailUrl === entry.thumbnailUrl;
}

// 保留中の動画が 24 時間を超えて経過しているかを判定する。
export function isStaleDeferredPost(
  storedDeferred: YouTubeWatcherRetryablePost | undefined,
  nowMs: number,
): boolean {
  return storedDeferred !== undefined
    && nowMs - new Date(storedDeferred.createdAt).getTime() > STALE_DEFERRED_POST_AGE_MS;
}

// 長く非公開のままの動画は、確認の間隔を空けて YouTube への問い合わせを減らす。
export function shouldSkipStaleDeferredEntry(
  recheckKey: string,
  isStaleDeferred: boolean,
  contentChanged: boolean,
  recheckAllDeferred: boolean | undefined,
  nowMs: number,
): boolean {
  if (!isStaleDeferred || contentChanged || recheckAllDeferred) {
    return false;
  }
  const lastCheckedAt = staleDeferredLastCheckedAt.get(recheckKey);
  return lastCheckedAt !== undefined && nowMs - lastCheckedAt < STALE_DEFERRED_RECHECK_INTERVAL_MS;
}

// 24 時間超の保留動画がまだ非公開だった確認時刻を記録する。
export function recordStaleDeferredCheck(recheckKey: string, nowMs: number): void {
  staleDeferredLastCheckedAt.set(recheckKey, nowMs);
}

// 保留でなくなった動画の記録を捨て、記録が増え続けないようにする。
export function pruneStaleDeferredChecks(activeDeferredKeys: ReadonlySet<string>): void {
  for (const key of staleDeferredLastCheckedAt.keys()) {
    if (!activeDeferredKeys.has(key)) {
      staleDeferredLastCheckedAt.delete(key);
    }
  }
}

// 動画が一般公開・再生可能かを確認する。確認に失敗したときは保留用のエラー文を返す。
export async function checkVideoPlayability(
  ctx: Pick<CoreDeps, "config" | "log">,
  entry: YouTubeFeedEntry,
  isPlayable: typeof isYouTubeVideoPubliclyPlayable,
): Promise<{ ok: true; playable: boolean } | { ok: false; error: string }> {
  try {
    const playable = await isPlayable(entry.videoId, {
      timeoutMs: ctx.config.YOUTUBE_REQUEST_TIMEOUT_MS,
    });
    return { ok: true, playable };
  } catch (error) {
    ctx.log.warn({ err: error, videoId: entry.videoId }, "youtube watcher availability check failed");
    return { ok: false, error: "動画の一般公開・再生状態を確認できなかったため、通知を保留しました。" };
  }
}

// スキャン用のアドバイザリロックを解放する。解放に失敗しても接続返却は止めない。
export async function releaseYouTubeWatcherScanLock(
  client: PoolClient,
  log: Pick<CoreDeps["log"], "warn">,
): Promise<void> {
  const released = await client
    .query<{ unlocked: boolean }>("SELECT pg_advisory_unlock(hashtext('youtube_watcher_scan')) AS unlocked")
    .catch((err) => {
      log.warn({ err }, "youtube watcher scan lock release failed");
      return null;
    });
  if (released && released.rows[0]?.unlocked !== true) {
    log.warn("youtube watcher scan lock was not held by its connection");
  }
}

// 通知先チャンネルを取得し、送信可能なテキストチャンネルまたは未アーカイブのスレッドだけ返す。
async function fetchTarget(client: Client, id: string): Promise<GuildTextBasedChannel | null> {
  const channel = await client.channels.fetch(id).catch(() => null);
  if (!channel || !("guildId" in channel) || !channel.isTextBased() || channel.isDMBased() || !channel.isSendable()) {
    return null;
  }
  if (channel.isThread() && (channel.archived || channel.locked)) {
    return null;
  }
  return channel;
}

// 先読みのタスクを、同時実行数が上限を超えないように順に実行する。
async function runWithConcurrency(
  tasks: ReadonlyArray<() => Promise<void>>,
  limit: number,
): Promise<void> {
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (nextIndex < tasks.length) {
      const task = tasks[nextIndex]!;
      nextIndex += 1;
      await task();
    }
  });
  await Promise.all(workers);
}

// 同じ YouTube チャンネルの購読群について、RSS・代替手段の取得結果を先読みする。
async function prefetchChannelGroupFeeds(
  channelId: string,
  group: readonly YouTubeWatchSubscription[],
  postStates: ReadonlyMap<string, YouTubeWatcherSubscriptionPostState>,
  fetchFeedOnce: (channelId: string) => Promise<YouTubeFeedResult>,
  fetchFallbackOnce: (channelId: string) => Promise<YouTubeChannelVideosResult>,
  prefetchedFeeds: Map<string, PrefetchedFeed>,
): Promise<void> {
  for (const subscription of group) {
    try {
      const { history } = postStates.get(subscription.id)!;
      // RSS を優先し、RSS が取れないときだけ代替手段（media-worker の動画一覧）で補う
      const feed = await resolveYouTubeWatcherEntries(channelId, history.sent, {
        failedVideoIds: history.failed,
        fetchFeed: fetchFeedOnce,
        fetchFallback: fetchFallbackOnce,
      });
      prefetchedFeeds.set(subscription.id, { ok: true, feed });
    } catch (error) {
      prefetchedFeeds.set(subscription.id, { ok: false, error });
    }
  }
}

// 購読一覧を YouTube チャンネル ID ごとにまとめる。
function groupSubscriptionsByChannel(
  subscriptions: readonly YouTubeWatchSubscription[],
): Map<string, YouTubeWatchSubscription[]> {
  const subscriptionsByChannel = new Map<string, YouTubeWatchSubscription[]>();
  for (const subscription of subscriptions) {
    const group = subscriptionsByChannel.get(subscription.youtubeChannelId);
    if (group) {
      group.push(subscription);
    } else {
      subscriptionsByChannel.set(subscription.youtubeChannelId, [subscription]);
    }
  }
  return subscriptionsByChannel;
}

// 通知順と last_error の更新順は購読順のまま保つため、取得だけを先に並列で済ませる。
// 同じ YouTube チャンネルの購読では、RSS と代替手段の取得を 1 回に共有する。
export async function prefetchYouTubeWatcherSubscriptions(
  ctx: PrefetchContext,
  subscriptions: readonly YouTubeWatchSubscription[],
  postStates: ReadonlyMap<string, YouTubeWatcherSubscriptionPostState>,
  deps: PrefetchDeps = {},
): Promise<PrefetchedSubscriptions> {
  // チャンネル単位で取得 Promise を共有し、重複購読でも取得を 1 回にまとめる。
  const feedFetches = new Map<string, Promise<YouTubeFeedResult>>();
  const fallbackFetches = new Map<string, Promise<YouTubeChannelVideosResult>>();
  const fetchFeedOnce = (channelId: string): Promise<YouTubeFeedResult> => {
    let pending = feedFetches.get(channelId);
    if (!pending) {
      pending = (deps.fetchFeed ?? fetchYouTubeChannelFeed)(channelId, {
        timeoutMs: ctx.config.ADHD_RSS_REQUEST_TIMEOUT_MS,
      });
      feedFetches.set(channelId, pending);
    }
    return pending;
  };
  const fetchFallbackOnce = (channelId: string): Promise<YouTubeChannelVideosResult> => {
    let pending = fallbackFetches.get(channelId);
    if (!pending) {
      pending = (deps.fetchFallback ?? fetchYouTubeChannelVideos)(channelId, {
        timeoutMs: ctx.config.ADHD_RSS_REQUEST_TIMEOUT_MS,
      });
      fallbackFetches.set(channelId, pending);
    }
    return pending;
  };

  // フィード取得と送信先チャンネル取得のタスクを組み立てて、並列上限付きで実行する。
  const feeds = new Map<string, PrefetchedFeed>();
  const targets = new Map<string, PrefetchedTarget>();
  const subscriptionsByChannel = groupSubscriptionsByChannel(subscriptions);
  const prefetchTasks: Array<() => Promise<void>> = [];
  for (const [channelId, group] of subscriptionsByChannel) {
    prefetchTasks.push(() => prefetchChannelGroupFeeds(
      channelId,
      group,
      postStates,
      fetchFeedOnce,
      fetchFallbackOnce,
      feeds,
    ));
  }
  for (const subscription of subscriptions) {
    prefetchTasks.push(async () => {
      try {
        const target = await fetchTarget(ctx.client, subscription.discordChannelId);
        targets.set(subscription.id, { ok: true, target });
      } catch (error) {
        targets.set(subscription.id, { ok: false, error });
      }
    });
  }
  await runWithConcurrency(prefetchTasks, YOUTUBE_WATCHER_PREFETCH_CONCURRENCY);
  return { feeds, targets };
}
