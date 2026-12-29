import { MessageFlags, type GuildTextBasedChannel, type Message } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { isDiscordMissingResourceError } from "../../core/discordErrors.js";
import { checkYouTubeVideoExistsViaWorker, type YouTubeVideoExistsResult } from "../youtube/mediaWorkerClient.js";
import {
  sendYouTubeWatcherNotification,
  type TranslateYouTubeWatcherPreview,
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
import type { fetchYouTubeChannelFeed, YouTubeFeedEntry } from "./youtubeRss.js";
import {
  isYouTubeVideoPubliclyPlayable,
  type fetchYouTubeChannelVideos,
} from "./youtubeWatcherFallback.js";
import {
  checkVideoPlayability,
  hasSamePostContent,
  isStaleDeferredPost,
  prefetchYouTubeWatcherSubscriptions,
  pruneStaleDeferredChecks,
  recordStaleDeferredCheck,
  releaseYouTubeWatcherScanLock,
  shouldSkipStaleDeferredEntry,
  staleDeferredKey,
  YOUTUBE_WATCHER_PREFETCH_CONCURRENCY,
  type PrefetchedFeed,
  type PrefetchedTarget,
} from "./youtubeWatcherScanHelpers.js";
import { cacheYouTubeVideoForPost, saveYouTubeVideoCacheReferenceForPost } from "../youtube/youtubeVideoCacheService.js";
import { createYouTubeVideoCacheMaintenanceForContext, YouTubeVideoCacheReferenceRecoveryError } from "../youtube/youtubeVideoCacheMaintenance.js";
import { persistYouTubeVideo, youtubeVideoPublicUrl } from "../youtube/youtubeWatcherVideoStore.js";
import {
  PostgresYouTubeWatcherRepository,
  toUnnotifiedEntries,
  type YouTubeWatcherRetryablePost,
  type YouTubeWatcherSubscriptionPostState,
  type YouTubeVideoCacheReferenceRecoveryCandidate,
  type YouTubeWatchSubscription,
} from "./youtubeWatcherRepository.js";
import { PostgresYouTubeVideoCacheRepository, youtubeGoogleVideoPendingError } from "../youtube/youtubeVideoCacheRepository.js";

export { YOUTUBE_WATCHER_PREFETCH_CONCURRENCY };
export type YouTubeWatcherController = { scanNow(): Promise<void>; stop(): void };
export const YOUTUBE_VIDEO_CACHE_REFERENCE_RECOVERY_PENDING = "youtube_video_cache_reference_recovery_pending";
const VIDEO_CACHE_REFERENCE_RECOVERY_LIMIT = 25;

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
    videoExists?: (videoId: string) => Promise<YouTubeVideoExistsResult>;
    resolveMedia?: (url: string) => Promise<{ status: "ok"; mediaUrl: string } | { status: "fallback"; reason: string }>;
  },
): Promise<YouTubeWatcherPostMedia> {
  const publicUrl = ctx.config.ADHD_VIDEO_PUBLIC_BASE_URL
    ? youtubeVideoPublicUrl(ctx.config.ADHD_VIDEO_PUBLIC_BASE_URL, candidate.entry.videoId)
    : null;
  const videoExists = deps.videoExists ?? checkYouTubeVideoExistsViaWorker;
  if (publicUrl) {
    const videoCheck = await videoExists(candidate.entry.videoId);
    if (videoCheck.status === "unavailable") {
      // ワーカーに接続できないだけで、保存済み動画を none へ上書きしない。
      throw new Error("media worker unavailable");
    }
    if (videoCheck.exists) {
      return { mediaMode: "vps", mediaUrl: publicUrl, lastError: null };
    }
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
    videoExists?: (videoId: string) => Promise<YouTubeVideoExistsResult>;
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

// スキャン処理が使う依存。通知内の翻訳で translateYouTubeWatcherPreview を使う。
type YouTubeWatcherScanDeps = Pick<CoreDeps, "config" | "log" | "client" | "mainPgPool" | "db">
  & { translateYouTubeWatcherPreview: TranslateYouTubeWatcherPreview };

type YouTubeWatcherScanOptions = {
  fetchFeed?: typeof fetchYouTubeChannelFeed;
  fetchFallback?: typeof fetchYouTubeChannelVideos;
  isPlayable?: typeof isYouTubeVideoPubliclyPlayable;
  sendNotification?: typeof sendYouTubeWatcherNotification;
  now?: () => number;
  /** true のときは、古い保留中の動画も間引かずに確認する（手動の実行で使う） */
  recheckAllDeferred?: boolean;
};

type ScanRunContext = {
  ctx: YouTubeWatcherScanDeps;
  repo: PostgresYouTubeWatcherRepository;
  cacheRepo: PostgresYouTubeVideoCacheRepository;
  cacheMaintenance: YouTubeWatcherCacheMaintenance | null;
  deps: YouTubeWatcherScanOptions;
  nowMs: number;
  activeDeferredKeys: Set<string>;
};

// 本番環境で保留になっている動画キャッシュ参照の復旧をまとめて試す。
async function recoverPendingVideoCacheReferences(
  ctx: YouTubeWatcherScanDeps,
  repo: PostgresYouTubeWatcherRepository,
  cacheRepo: PostgresYouTubeVideoCacheRepository,
): Promise<void> {
  if (ctx.config.BOT_PROFILE !== "production") {
    return;
  }
  const candidates = await repo.listVideoCacheReferenceRecoveryCandidates(VIDEO_CACHE_REFERENCE_RECOVERY_LIMIT);
  for (const candidate of candidates) {
    await recoverYouTubeWatcherVideoCacheReferenceCandidate(ctx, repo, cacheRepo, candidate).catch((error) => {
      ctx.log.warn({ err: error, videoId: candidate.entry.videoId }, "youtube cache reference recovery save failed");
    });
  }
}

// 通知の送信やキャッシュ参照保存に失敗したとき、送信済みかどうかに応じて投稿状態を記録する。
async function handleYouTubeWatchEntryError(
  run: Pick<ScanRunContext, "ctx" | "repo">,
  subscriptionId: string,
  entry: YouTubeFeedEntry,
  sentToDiscord: boolean,
  notification: YouTubeWatcherNotificationResult | undefined,
  error: unknown,
): Promise<string> {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof YouTubeVideoCacheReferenceRecoveryError && !error.messageDeleted && notification) {
    await saveYouTubeWatcherReferenceRecoveryPending(run.repo, subscriptionId, entry, notification);
  } else if (shouldMarkYouTubeWatcherPostFailed(sentToDiscord, error)) {
    await run.repo.savePost(subscriptionId, entry, { status: "failed", error: message });
  }
  run.ctx.log.warn({ err: error, subscriptionId, videoId: entry.videoId }, "youtube watcher post failed");
  return message;
}

// 購読内の未通知動画 1 件について、保留保存・公開確認・通知送信・送信済み保存を順に行う。
async function processYouTubeWatchEntry(
  run: ScanRunContext,
  subscription: YouTubeWatchSubscription,
  target: GuildTextBasedChannel,
  entry: YouTubeFeedEntry,
  storedDeferred: YouTubeWatcherRetryablePost | undefined,
): Promise<string | undefined> {
  // 古い保留動画の間引き対象かを判定する。
  const recheckKey = staleDeferredKey(subscription.id, entry.videoId);
  if (storedDeferred) {
    run.activeDeferredKeys.add(recheckKey);
  }
  const contentChanged = storedDeferred !== undefined && !hasSamePostContent(storedDeferred, entry);
  const isStaleDeferred = isStaleDeferredPost(storedDeferred, run.nowMs);
  if (shouldSkipStaleDeferredEntry(recheckKey, isStaleDeferred, contentChanged, run.deps.recheckAllDeferred, run.nowMs)) {
    return undefined;
  }

  let sentToDiscord = false;
  let notification: YouTubeWatcherNotificationResult | undefined;
  try {
    // 確認途中の障害でも、次回のスキャンで再確認できるよう先に保留を保存する。
    // 同じ内容で保留済みなら、毎分のスキャンで同じ行を更新し続けないよう保存を省く。
    if (!storedDeferred || contentChanged) {
      await run.repo.savePost(subscription.id, entry, { status: "deferred" });
    }

    // 一般公開・再生可能かを確認し、確認失敗や未公開ならここで保留のまま終える。
    const availability = await checkVideoPlayability(
      run.ctx,
      entry,
      run.deps.isPlayable ?? isYouTubeVideoPubliclyPlayable,
    );
    if (!availability.ok) {
      return availability.error;
    }
    if (!availability.playable) {
      // 確認に失敗した回は記録しない。次のスキャンで再確認し、「最終エラー」を実際の状態に合わせる。
      if (isStaleDeferred) {
        recordStaleDeferredCheck(recheckKey, run.nowMs);
      }
      return undefined;
    }

    // 送信前に pending を記録し、Discord 送信後にキャッシュ参照と sent を保存する。
    await run.repo.savePost(subscription.id, entry, { status: "pending" });
    const cacheMaintenance = run.cacheMaintenance;
    notification = await (run.deps.sendNotification ?? sendYouTubeWatcherNotification)(run.ctx, target, entry, {
      cacheForPost: cacheMaintenance
        ? (candidate, mediaResolver) => cacheYouTubeWatcherVideo(run.ctx, candidate, run.cacheRepo, {
          maintenance: cacheMaintenance,
          mediaResolver,
          attachmentSizeLimitBytes: youtubeAttachmentSizeLimitForPremiumTier(target.guild?.premiumTier),
        })
        : undefined,
    });
    sentToDiscord = true;
    const savedMedia = await saveYouTubeWatcherVideoCacheReference(run.ctx, run.cacheRepo, target, entry, notification);
    const durableMediaUrl = savedMedia?.mediaMode === "vps" ? savedMedia.mediaUrl ?? null : null;
    await run.repo.savePost(subscription.id, entry, { status: "sent", messageId: notification.message.id, durableMediaUrl });
    return undefined;
  } catch (error) {
    return await handleYouTubeWatchEntryError(run, subscription.id, entry, sentToDiscord, notification, error);
  }
}

// 購読 1 件について、先読み結果を確認し、未通知動画を順に処理して最終エラーを更新する。
async function processYouTubeWatchSubscription(
  run: ScanRunContext,
  subscription: YouTubeWatchSubscription,
  postState: YouTubeWatcherSubscriptionPostState,
  prefetchedFeed: PrefetchedFeed,
  prefetchedTarget: PrefetchedTarget,
): Promise<void> {
  // フィード先読みの結果を確認し、失敗かつ再試行対象が無ければ次の購読へ進む。
  const { history, retryablePosts: retryable } = postState;
  if (!prefetchedFeed.ok) {
    throw prefetchedFeed.error;
  }
  const feed = prefetchedFeed.feed;
  if (!feed.ok) {
    await run.repo.setError(subscription.id, feed.error);
    run.ctx.log.warn({ subscriptionId: subscription.id, error: feed.error }, "youtube watcher RSS scan failed");
    if (!retryable.length) {
      return;
    }
  }
  if (feed.ok && feed.usedFallback) {
    run.ctx.log.warn(
      { subscriptionId: subscription.id, notice: feed.notice, entries: feed.entries.length },
      "youtube watcher RSS failed; used fallback",
    );
  }

  // 送信先チャンネルを確認し、利用不可ならエラーを記録して次の購読へ進む。
  if (!prefetchedTarget.ok) {
    throw prefetchedTarget.error;
  }
  const target = prefetchedTarget.target;
  if (!target) {
    const error = "通知先チャンネルまたはスレッドへ送信できません。";
    await run.repo.setError(subscription.id, error);
    run.ctx.log.warn({ subscriptionId: subscription.id }, "youtube watcher target is unavailable");
    return;
  }

  // RSS から消えた公開待ち・送信失敗の動画も再確認し、RSS に残っていれば新しい情報を使う。
  const entries = toUnnotifiedEntries([...new Map([...retryable, ...(feed.ok ? feed.entries : [])]
    .map((entry) => [entry.videoId, entry])).values()], history.sent);
  // retryable には送信失敗の行も含まれる。失敗から保留への更新は必要なので、保留済みの行だけを残す。
  const deferredPosts = new Map(retryable
    .filter((post) => !history.failed.has(post.videoId))
    .map((post) => [post.videoId, post]));

  let lastPostError: string | null = null;
  for (const entry of entries) {
    const postError = await processYouTubeWatchEntry(run, subscription, target, entry, deferredPosts.get(entry.videoId));
    if (postError !== undefined) {
      lastPostError = postError;
    }
  }

  // 代替手段を使ったときは、投稿に失敗していなくても RSS の失敗を「最終エラー」に残す
  await run.repo.setError(subscription.id, lastPostError ?? (feed.ok ? feed.notice ?? null : feed.error));
}

export async function scanYouTubeWatcher(
  ctx: YouTubeWatcherScanDeps,
  deps: YouTubeWatcherScanOptions = {},
): Promise<void> {
  const nowMs = (deps.now ?? Date.now)();
  const activeDeferredKeys = new Set<string>();
  const client = await ctx.mainPgPool.connect();
  let locked = false;

  try {
    // スキャンの多重実行を防ぐため、DB のアドバイザリロックを取得する。
    const lock = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(hashtext('youtube_watcher_scan')) AS locked",
    );
    locked = lock.rows[0]?.locked === true;
    if (!locked) {
      return;
    }

    // 依存リポジトリを準備し、本番環境では保留中のキャッシュ参照を復旧する。
    const repo = new PostgresYouTubeWatcherRepository(client);
    const cacheRepo = new PostgresYouTubeVideoCacheRepository(ctx.mainPgPool);
    const cacheMaintenance = ctx.config.BOT_PROFILE === "production"
      ? createYouTubeVideoCacheMaintenanceForContext(ctx)
      : null;
    await recoverPendingVideoCacheReferences(ctx, repo, cacheRepo);

    // 有効な購読と投稿履歴を読み込み、フィードと送信先チャンネルを並列で先読みする。
    const subscriptions = await repo.list(ctx.config.GUILD_ID, true);
    const postStates = await repo.loadSubscriptionPostStates(
      subscriptions.map((subscription) => subscription.id),
    );
    const prefetched = await prefetchYouTubeWatcherSubscriptions(ctx, subscriptions, postStates, deps);

    // 購読順に未通知動画を処理し、最後に不要になった保留記録を掃除する。
    const run: ScanRunContext = { ctx, repo, cacheRepo, cacheMaintenance, deps, nowMs, activeDeferredKeys };
    for (const subscription of subscriptions) {
      await processYouTubeWatchSubscription(
        run,
        subscription,
        postStates.get(subscription.id)!,
        prefetched.feeds.get(subscription.id)!,
        prefetched.targets.get(subscription.id)!,
      );
    }
    pruneStaleDeferredChecks(activeDeferredKeys);
  } finally {
    if (locked) {
      await releaseYouTubeWatcherScanLock(client, ctx.log);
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
