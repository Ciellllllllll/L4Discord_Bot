import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { MessageFlags, type Client, type GuildTextBasedChannel, type Message } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { isDiscordMissingResourceError } from "../../core/discordErrors.js";
import {
  sendYouTubeWatcherNotification,
  type YouTubeWatcherNotificationResult,
  type YouTubeWatcherPostMedia,
} from "./adhdYouTubeExpansion.js";
import { replacePreviewMedia } from "../../core/previewMedia.js";
import { youtubeAttachmentSizeLimitForPremiumTier } from "../linkPreviews/youtube/youtubeMediaAttachment.js";
import {
  isGoogleVideoMediaUrl,
  resolveYouTubeVideoMedia,
  resolveYouTubeVideoMediaWithRetry,
} from "../youtube/youtubeVideoMedia.js";
import { fetchYouTubeChannelFeed, type YouTubeFeedEntry } from "./youtubeRss.js";
import {
  fetchYouTubeChannelVideos,
  isYouTubeVideoPubliclyPlayable,
  resolveYouTubeWatcherEntries,
  type YouTubeChannelVideosResult,
  type YouTubeFeedResult,
} from "./youtubeWatcherFallback.js";
import { cacheYouTubeVideoForPost, saveYouTubeVideoCacheReferenceForPost } from "../youtube/youtubeVideoCacheService.js";
import { createYouTubeVideoCacheMaintenanceForContext, YouTubeVideoCacheReferenceRecoveryError } from "../youtube/youtubeVideoCacheMaintenance.js";
import { persistYouTubeVideo, youtubeVideoPublicUrl } from "../youtube/youtubeWatcherVideoStore.js";
import { PostgresYouTubeWatcherRepository, toUnnotifiedEntries, type YouTubeVideoCacheReferenceRecoveryCandidate, type YouTubeWatchSubscription } from "./youtubeWatcherRepository.js";
import { PostgresYouTubeVideoCacheRepository, youtubeGoogleVideoPendingError } from "../youtube/youtubeVideoCacheRepository.js";
import type { PreviewTranslationDeps } from "../linkPreviews/shared/previewTranslationGate.js";

export type YouTubeWatcherController = { scanNow(): Promise<void>; stop(): void };
export const YOUTUBE_VIDEO_CACHE_REFERENCE_RECOVERY_PENDING = "youtube_video_cache_reference_recovery_pending";
const STALE_DEFERRED_POST_AGE_MS = 24 * 60 * 60 * 1000;
const STALE_DEFERRED_RECHECK_INTERVAL_MS = 10 * 60 * 1000;
// 購読ごとの RSS・代替手段・通知先チャンネルの先読みを同時に走らせる上限。
// YouTube と Discord へのアクセスが一斉に集中しないよう、少なめに抑える。
export const YOUTUBE_WATCHER_PREFETCH_CONCURRENCY = 8;
// 24時間を超えて保留中の動画について、まだ非公開だと確認できた時刻。
// メモリだけに持ち、再起動後はすぐ再確認する。
const staleDeferredLastCheckedAt = new Map<string, number>();

function staleDeferredKey(subscriptionId: string, videoId: string): string {
  return `${subscriptionId}:${videoId}`;
}

type YouTubeWatcherCacheRepository = Pick<PostgresYouTubeVideoCacheRepository, "withVideoCacheLock">;

type YouTubeWatcherCacheMaintenance = {
  fallbackVideos(videoIds: readonly string[]): Promise<void>;
  restoreCachedVideo(videoId: string, mediaUrl: string): Promise<void>;
};

export async function cacheYouTubeWatcherVideo(
  ctx: Pick<CoreDeps, "config" | "log">,
  entry: YouTubeFeedEntry,
  repo: YouTubeWatcherCacheRepository,
  deps: {
    persistVideo?: typeof persistYouTubeVideo;
    resolveMedia?: (url: string) => Promise<{ status: "ok"; mediaUrl: string } | { status: "fallback"; reason: string }>;
    mediaResolver?: typeof resolveYouTubeVideoMedia;
    attachmentSizeLimitBytes?: number;
    maintenance: YouTubeWatcherCacheMaintenance;
  },
): Promise<YouTubeWatcherPostMedia> {
  return cacheYouTubeVideoForPost(ctx as Pick<CoreDeps, "config" | "log" | "client" | "mainPgPool">, {
    videoId: entry.videoId,
    videoUrl: entry.videoUrl,
  }, { repo, ...deps });
}

async function fetchTarget(client: Client, id: string): Promise<GuildTextBasedChannel | null> {
  const channel = await client.channels.fetch(id).catch(() => null);
  if (!channel || !("guildId" in channel) || !channel.isTextBased() || channel.isDMBased() || !channel.isSendable()) return null;
  if (channel.isThread() && (channel.archived || channel.locked)) return null;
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

export async function saveYouTubeWatcherVideoCacheReference(
  ctx: Pick<CoreDeps, "config" | "log">,
  repo: Pick<PostgresYouTubeVideoCacheRepository, "upsertVideoCacheReference" | "updateVideoCacheReferenceMedia" | "withVideoCacheLock">,
  target: Pick<GuildTextBasedChannel, "guildId" | "id">,
  entry: YouTubeFeedEntry,
  notification: YouTubeWatcherNotificationResult,
  deps: { resolveMedia?: (url: string) => Promise<{ status: "ok"; mediaUrl: string } | { status: "fallback"; reason: string }> } = {},
): Promise<YouTubeWatcherPostMedia | undefined> {
  if (!notification.media) return undefined;
  return saveYouTubeVideoCacheReferenceForPost(ctx, repo, {
    guildId: target.guildId,
    channelId: target.id,
  }, {
    videoId: entry.videoId,
    videoUrl: entry.videoUrl,
  }, {
    message: notification.message,
    media: notification.media,
  }, deps);
}

export function shouldMarkYouTubeWatcherPostFailed(sentToDiscord: boolean, error: unknown): boolean {
  return !sentToDiscord || (error instanceof YouTubeVideoCacheReferenceRecoveryError && error.messageDeleted);
}

export async function saveYouTubeWatcherReferenceRecoveryPending(
  repo: Pick<PostgresYouTubeWatcherRepository, "savePost">,
  subscriptionId: string,
  entry: YouTubeFeedEntry,
  notification: Pick<YouTubeWatcherNotificationResult, "message">,
): Promise<void> {
  await repo.savePost(subscriptionId, entry, {
    status: "pending",
    messageId: notification.message.id,
    error: YOUTUBE_VIDEO_CACHE_REFERENCE_RECOVERY_PENDING,
  });
}

const isUnknownDiscordResourceError = isDiscordMissingResourceError;

async function resolveYouTubeWatcherRecoveryMedia(
  ctx: Pick<CoreDeps, "config" | "log">,
  candidate: YouTubeVideoCacheReferenceRecoveryCandidate,
  deps: {
    videoExists?: (videoId: string) => Promise<boolean>;
    resolveMedia?: (url: string) => Promise<{ status: "ok"; mediaUrl: string } | { status: "fallback"; reason: string }>;
  },
): Promise<YouTubeWatcherPostMedia> {
  const publicUrl = ctx.config.ADHD_VIDEO_PUBLIC_BASE_URL
    ? youtubeVideoPublicUrl(ctx.config.ADHD_VIDEO_PUBLIC_BASE_URL, candidate.entry.videoId)
    : null;
  const videoExists = deps.videoExists ?? ((videoId) => access(
    join(ctx.config.ADHD_VIDEO_FILES_DIR, `${videoId}.mp4`),
    constants.F_OK,
  ).then(() => true).catch(() => false));
  if (publicUrl && await videoExists(candidate.entry.videoId)) {
    return { mediaMode: "vps", mediaUrl: publicUrl, lastError: null };
  }
  try {
    const resolved = await (deps.resolveMedia ?? ((url) => resolveYouTubeVideoMediaWithRetry(url, {
      timeoutMs: ctx.config.YOUTUBE_REQUEST_TIMEOUT_MS,
      maxBytes: Number.MAX_SAFE_INTEGER,
    })))(candidate.entry.videoUrl);
    if (resolved.status === "ok") {
      if (isGoogleVideoMediaUrl(resolved.mediaUrl)) {
        return { mediaMode: "google", mediaUrl: resolved.mediaUrl, lastError: null };
      }
      return { mediaMode: "none", lastError: youtubeGoogleVideoPendingError("invalid_google_url") };
    }
    return { mediaMode: "none", lastError: youtubeGoogleVideoPendingError(resolved.reason) };
  } catch (error) {
    ctx.log.warn({ err: error, videoId: candidate.entry.videoId }, "youtube cache reference recovery media resolution failed");
    return { mediaMode: "none", lastError: youtubeGoogleVideoPendingError("inner_tube_error") };
  }
}

export async function recoverYouTubeWatcherVideoCacheReferenceCandidate(
  ctx: Pick<CoreDeps, "config" | "log" | "client">,
  repo: Pick<PostgresYouTubeWatcherRepository, "savePost">,
  cacheRepo: Pick<PostgresYouTubeVideoCacheRepository, "upsertVideoCacheReference" | "updateVideoCacheReferenceMedia" | "withVideoCacheLock">,
  candidate: YouTubeVideoCacheReferenceRecoveryCandidate,
  deps: {
    videoExists?: (videoId: string) => Promise<boolean>;
    resolveMedia?: (url: string) => Promise<{ status: "ok"; mediaUrl: string } | { status: "fallback"; reason: string }>;
  } = {},
): Promise<void> {
  const save = (status: "pending" | "sent" | "failed", error?: string, durableMediaUrl?: string | null) => repo.savePost(candidate.subscriptionId, candidate.entry, {
    status,
    messageId: candidate.discordMessageId,
    ...(error ? { error } : {}),
    ...(durableMediaUrl !== undefined ? { durableMediaUrl } : {}),
  });
  let channel: Awaited<ReturnType<typeof ctx.client.channels.fetch>>;
  try {
    channel = await ctx.client.channels.fetch(candidate.discordChannelId);
  } catch (error) {
    await save(isUnknownDiscordResourceError(error) ? "failed" : "pending", YOUTUBE_VIDEO_CACHE_REFERENCE_RECOVERY_PENDING);
    return;
  }
  if (!channel || !("messages" in channel)) {
    await save("failed", YOUTUBE_VIDEO_CACHE_REFERENCE_RECOVERY_PENDING);
    return;
  }
  let message: Message;
  try {
    message = await channel.messages.fetch(candidate.discordMessageId);
  } catch (error) {
    await save(isUnknownDiscordResourceError(error) ? "failed" : "pending", YOUTUBE_VIDEO_CACHE_REFERENCE_RECOVERY_PENDING);
    return;
  }
  if (message.author.id !== ctx.client.user?.id || !Array.isArray(message.components)) {
    await save("failed", YOUTUBE_VIDEO_CACHE_REFERENCE_RECOVERY_PENDING);
    return;
  }
  try {
    const media = await resolveYouTubeWatcherRecoveryMedia(ctx, candidate, deps);
    const displayMediaUrl = media.mediaMode === "none" ? undefined : media.mediaUrl;
    try {
      await message.edit({
        components: replacePreviewMedia(
          message.components.map((component) => component.toJSON()),
          displayMediaUrl,
          { fallback: true },
        ),
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { parse: [], repliedUser: false },
      });
    } catch (error) {
      await save(isUnknownDiscordResourceError(error) ? "failed" : "pending", YOUTUBE_VIDEO_CACHE_REFERENCE_RECOVERY_PENDING);
      return;
    }
    const savedMedia = await saveYouTubeVideoCacheReferenceForPost(ctx, cacheRepo, {
      guildId: candidate.guildId,
      channelId: candidate.discordChannelId,
    }, {
      videoId: candidate.entry.videoId,
      videoUrl: candidate.entry.videoUrl,
    }, { message, media }, deps);
    await save("sent", undefined, savedMedia.mediaMode === "vps" ? savedMedia.mediaUrl ?? null : null);
  } catch (error) {
    if (error instanceof YouTubeVideoCacheReferenceRecoveryError && error.messageDeleted) {
      await save("failed", error.message);
      return;
    }
    await save("pending", YOUTUBE_VIDEO_CACHE_REFERENCE_RECOVERY_PENDING);
  }
}

// 保存済みの動画情報が、今回取得した内容と同じかを判定する。
function hasSamePostContent(stored: YouTubeFeedEntry, entry: YouTubeFeedEntry): boolean {
  return stored.title === entry.title
    && stored.channelTitle === entry.channelTitle
    && stored.publishedAt === entry.publishedAt
    && stored.videoUrl === entry.videoUrl
    && stored.thumbnailUrl === entry.thumbnailUrl;
}

// スキャン処理が使う依存。通知内の翻訳で aiRouter を使う。
// ai の型は linkPreviews 側の依存型から取り出す (youtubeWatcher → ai は許可リストにないため)。
type YouTubeWatcherScanDeps = Pick<CoreDeps, "config" | "log" | "client" | "mainPgPool" | "db">
  & { aiRouter: NonNullable<PreviewTranslationDeps["router"]> };

type YouTubeWatcherFeedResult = Awaited<ReturnType<typeof resolveYouTubeWatcherEntries>>;
type PrefetchedFeed = { ok: true; feed: YouTubeWatcherFeedResult } | { ok: false; error: unknown };
type PrefetchedTarget =
  | { ok: true; target: GuildTextBasedChannel | null }
  | { ok: false; error: unknown };

export async function scanYouTubeWatcher(ctx: YouTubeWatcherScanDeps, deps: {
  fetchFeed?: typeof fetchYouTubeChannelFeed;
  fetchFallback?: typeof fetchYouTubeChannelVideos;
  isPlayable?: typeof isYouTubeVideoPubliclyPlayable;
  sendNotification?: typeof sendYouTubeWatcherNotification;
  now?: () => number;
  /** true のときは、古い保留中の動画も間引かずに確認する（手動の実行で使う） */
  recheckAllDeferred?: boolean;
} = {}): Promise<void> {
  const nowMs = (deps.now ?? Date.now)();
  const activeDeferredKeys = new Set<string>();
  const client = await ctx.mainPgPool.connect();
  let locked = false;
  try {
  const lock = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtext('youtube_watcher_scan')) AS locked");
  locked = lock.rows[0]?.locked === true;
   if (!locked) return;
   const repo = new PostgresYouTubeWatcherRepository(client);
   const cacheRepo = new PostgresYouTubeVideoCacheRepository(ctx.mainPgPool);
   const cacheMaintenance = ctx.config.BOT_PROFILE === "production"
     ? createYouTubeVideoCacheMaintenanceForContext(ctx)
     : null;
   if (ctx.config.BOT_PROFILE === "production") {
     for (const candidate of await repo.listVideoCacheReferenceRecoveryCandidates(25)) {
       await recoverYouTubeWatcherVideoCacheReferenceCandidate(ctx, repo, cacheRepo, candidate).catch((error) => {
         ctx.log.warn({ err: error, videoId: candidate.entry.videoId }, "youtube cache reference recovery save failed");
       });
     }
   }
  const subscriptions = await repo.list(ctx.config.GUILD_ID, true);
  const postStates = await repo.loadSubscriptionPostStates(
    subscriptions.map((subscription) => subscription.id),
  );
  // 通知順と last_error の更新順は購読順のまま保つため、取得だけを先に並列で済ませる。
  // 同じ YouTube チャンネルの購読では、RSS と代替手段の取得を 1 回に共有する。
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
  const prefetchedFeeds = new Map<string, PrefetchedFeed>();
  const prefetchedTargets = new Map<string, PrefetchedTarget>();
  const subscriptionsByChannel = new Map<string, YouTubeWatchSubscription[]>();
  for (const subscription of subscriptions) {
    const group = subscriptionsByChannel.get(subscription.youtubeChannelId);
    if (group) {
      group.push(subscription);
    } else {
      subscriptionsByChannel.set(subscription.youtubeChannelId, [subscription]);
    }
  }
  const prefetchTasks: Array<() => Promise<void>> = [];
  for (const [channelId, group] of subscriptionsByChannel) {
    prefetchTasks.push(async () => {
      for (const subscription of group) {
        try {
          const { history } = postStates.get(subscription.id)!;
          // RSS を優先し、RSS が取れないときだけ代替手段（youtubei.js の動画一覧）で補う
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
    });
  }
  for (const subscription of subscriptions) {
    prefetchTasks.push(async () => {
      try {
        const target = await fetchTarget(ctx.client, subscription.discordChannelId);
        prefetchedTargets.set(subscription.id, { ok: true, target });
      } catch (error) {
        prefetchedTargets.set(subscription.id, { ok: false, error });
      }
    });
  }
  await runWithConcurrency(prefetchTasks, YOUTUBE_WATCHER_PREFETCH_CONCURRENCY);
  for (const subscription of subscriptions) {
    const { history, retryablePosts: retryable } = postStates.get(subscription.id)!;
    const prefetchedFeed = prefetchedFeeds.get(subscription.id)!;
    if (!prefetchedFeed.ok) {
      throw prefetchedFeed.error;
    }
    const feed = prefetchedFeed.feed;
    if (!feed.ok) {
      await repo.setError(subscription.id, feed.error);
      ctx.log.warn({ subscriptionId: subscription.id, error: feed.error }, "youtube watcher RSS scan failed");
      if (!retryable.length) continue;
    }
    if (feed.ok && feed.usedFallback) {
      ctx.log.warn({ subscriptionId: subscription.id, notice: feed.notice, entries: feed.entries.length }, "youtube watcher RSS failed; used fallback");
    }
    const prefetchedTarget = prefetchedTargets.get(subscription.id)!;
    if (!prefetchedTarget.ok) {
      throw prefetchedTarget.error;
    }
    const target = prefetchedTarget.target;
    if (!target) {
      const error = "通知先チャンネルまたはスレッドへ送信できません。";
      await repo.setError(subscription.id, error);
      ctx.log.warn({ subscriptionId: subscription.id }, "youtube watcher target is unavailable");
      continue;
    }
    let lastPostError: string | null = null;
    // RSS から消えた公開待ち・送信失敗の動画も再確認し、RSS に残っていれば新しい情報を使う。
    const entries = toUnnotifiedEntries([...new Map([...retryable, ...(feed.ok ? feed.entries : [])]
      .map((entry) => [entry.videoId, entry])).values()], history.sent);
    // retryable には送信失敗の行も含まれる。失敗から保留への更新は必要なので、保留済みの行だけを残す。
    const deferredPosts = new Map(retryable
      .filter((post) => !history.failed.has(post.videoId))
      .map((post) => [post.videoId, post]));
    for (const entry of entries) {
      let sentToDiscord = false;
      let notification: YouTubeWatcherNotificationResult | undefined;
      const recheckKey = staleDeferredKey(subscription.id, entry.videoId);
      const storedDeferred = deferredPosts.get(entry.videoId);
      if (storedDeferred) activeDeferredKeys.add(recheckKey);
      const contentChanged = storedDeferred !== undefined && !hasSamePostContent(storedDeferred, entry);
      const isStaleDeferred = storedDeferred !== undefined
        && nowMs - new Date(storedDeferred.createdAt).getTime() > STALE_DEFERRED_POST_AGE_MS;
      // 長く非公開のままの動画は、確認の間隔を空けて YouTube への問い合わせを減らす。
      if (isStaleDeferred && !contentChanged && !deps.recheckAllDeferred) {
        const lastCheckedAt = staleDeferredLastCheckedAt.get(recheckKey);
        if (lastCheckedAt !== undefined && nowMs - lastCheckedAt < STALE_DEFERRED_RECHECK_INTERVAL_MS) {
          continue;
        }
      }
      try {
        // 確認途中の障害でも、次回のスキャンで再確認できるよう先に保留を保存する。
        // 同じ内容で保留済みなら、毎分のスキャンで同じ行を更新し続けないよう保存を省く。
        if (!storedDeferred || contentChanged) {
          await repo.savePost(subscription.id, entry, { status: "deferred" });
        }
        let playable: boolean;
        try {
          playable = await (deps.isPlayable ?? isYouTubeVideoPubliclyPlayable)(entry.videoId, { timeoutMs: ctx.config.YOUTUBE_REQUEST_TIMEOUT_MS });
        } catch (error) {
          lastPostError = "動画の一般公開・再生状態を確認できなかったため、通知を保留しました。";
          ctx.log.warn({ err: error, videoId: entry.videoId }, "youtube watcher availability check failed");
          continue;
        }
        if (!playable) {
          // 確認に失敗した回は記録しない。次のスキャンで再確認し、「最終エラー」を実際の状態に合わせる。
          if (isStaleDeferred) {
            staleDeferredLastCheckedAt.set(recheckKey, nowMs);
          }
          continue;
        }
        await repo.savePost(subscription.id, entry, { status: "pending" });
        notification = await (deps.sendNotification ?? sendYouTubeWatcherNotification)(ctx, target, entry, {
          cacheForPost: cacheMaintenance
            ? (candidate, mediaResolver) => cacheYouTubeWatcherVideo(ctx, candidate, cacheRepo, {
              maintenance: cacheMaintenance,
              mediaResolver,
              attachmentSizeLimitBytes: youtubeAttachmentSizeLimitForPremiumTier(target.guild?.premiumTier),
            })
            : undefined,
        });
        sentToDiscord = true;
        const savedMedia = await saveYouTubeWatcherVideoCacheReference(ctx, cacheRepo, target, entry, notification);
        const durableMediaUrl = savedMedia?.mediaMode === "vps" ? savedMedia.mediaUrl ?? null : null;
        await repo.savePost(subscription.id, entry, { status: "sent", messageId: notification.message.id, durableMediaUrl });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof YouTubeVideoCacheReferenceRecoveryError && !error.messageDeleted && notification) {
          await saveYouTubeWatcherReferenceRecoveryPending(repo, subscription.id, entry, notification);
        } else if (shouldMarkYouTubeWatcherPostFailed(sentToDiscord, error)) {
          await repo.savePost(subscription.id, entry, { status: "failed", error: message });
        }
        lastPostError = message;
        ctx.log.warn({ err: error, subscriptionId: subscription.id, videoId: entry.videoId }, "youtube watcher post failed");
      }
    }
    // 代替手段を使ったときは、投稿に失敗していなくても RSS の失敗を「最終エラー」に残す
    await repo.setError(subscription.id, lastPostError ?? (feed.ok ? feed.notice ?? null : feed.error));
  }
  // 保留でなくなった動画の記録を捨て、記録が増え続けないようにする。
  for (const key of staleDeferredLastCheckedAt.keys()) {
    if (!activeDeferredKeys.has(key)) {
      staleDeferredLastCheckedAt.delete(key);
    }
  }
  } finally {
    if (locked) {
      const released = await client.query<{ unlocked: boolean }>("SELECT pg_advisory_unlock(hashtext('youtube_watcher_scan')) AS unlocked")
        .catch((err) => { ctx.log.warn({ err }, "youtube watcher scan lock release failed"); return null; });
      if (released && released.rows[0]?.unlocked !== true) ctx.log.warn("youtube watcher scan lock was not held by its connection");
    }
    client.release();
  }
}

export function startYouTubeWatcher(ctx: YouTubeWatcherScanDeps): YouTubeWatcherController | null {
  if (!ctx.config.ADHD_WATCHER_ENABLED) return null;
  let stopped = false;
  let running: Promise<void> | null = null;
  const scanNow = async () => {
    if (stopped || running) return running ?? undefined;
    running = scanYouTubeWatcher(ctx).catch((err) => ctx.log.warn({ err }, "youtube watcher scan failed")).finally(() => { running = null; });
    return running;
  };
  void scanNow();
  const interval = setInterval(() => void scanNow(), ctx.config.ADHD_POLL_INTERVAL_MS);
  return { scanNow, stop: () => { stopped = true; clearInterval(interval); } };
}

export function youtubeSubscriptionSummary(subscription: YouTubeWatchSubscription): string {
  return `${subscription.enabled ? "有効" : "無効"} ${subscription.sourceUrl} → <#${subscription.discordChannelId}>${subscription.lastError ? `\n最終エラー: ${subscription.lastError.slice(0, 120)}` : ""}`;
}
