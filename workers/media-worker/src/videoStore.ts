import { constants } from "node:fs";
import { lookup as dnsLookup } from "node:dns/promises";
import { access, rename, rm, stat, statfs as nodeStatfs } from "node:fs/promises";
import { join } from "node:path";
import {
  downloadAndMuxAdaptiveYouTubeVideo,
  downloadYouTubeVideoPart,
  isFfmpegAvailable,
  resolveAdaptiveWithFfmpegCheck,
} from "./youtubeAdaptiveMux.js";
import type { resolveYouTubeAdaptiveVideoMedia } from "./youtubeAdaptiveMedia.js";
import { isGoogleVideoMediaUrl, resolveYouTubeVideoMedia, resolveYouTubeVideoMediaWithRetry } from "./youtubeMedia.js";
import {
  cleanupYouTubeVideoCache,
  DEFAULT_CACHE_MAX_BYTES,
  DEFAULT_RETENTION_DAYS,
  evictVideos,
  inFlightVerifyVideoIds,
  planYouTubeVideoCacheCleanup,
  readCachedVideos,
  withYouTubeVideoCacheLock,
} from "./videoCache.js";
import { isMp4ContentType, verifyPublicVideo, youtubeVideoPublicUrl } from "./publicVideoUrl.js";
import type { LookupHost } from "./publicVideoUrl.js";

export { cleanupYouTubeVideoCache, planYouTubeVideoCacheCleanup } from "./videoCache.js";
export type { YouTubeVideoCacheCleanupOptions, YouTubeVideoCacheFile } from "./videoCache.js";
export {
  requestPinnedAddress,
  validatePublicBaseUrl,
  youtubeVideoPublicUrl,
} from "./publicVideoUrl.js";
export type { HostAddress, LookupHost } from "./publicVideoUrl.js";

export type PersistedYouTubeVideo =
  | { status: "cached"; mediaUrl: string; evictedVideoIds: string[] }
  | { status: "fallback"; reason: string; googleVideoUrl?: string; evictedVideoIds: string[] };

type StatFsResult = { bavail: number | bigint; bsize: number | bigint };

export type PersistYouTubeVideoOptions = {
  directory: string;
  publicBaseUrl: string;
  timeoutMs: number;
  minFreeBytes: number;
  cacheMaxBytes?: number;
  retentionDays?: number;
  now?: () => number;
  moveFile?: (fromPath: string, toPath: string) => Promise<void>;
  removeFile?: (path: string) => Promise<void>;
  commitEviction?: (markerPath: string) => Promise<void>;
  fetcher?: typeof fetch;
  mediaResolver?: typeof resolveYouTubeVideoMedia;
  adaptiveMediaResolver?: typeof resolveYouTubeAdaptiveVideoMedia;
  adaptiveMuxer?: typeof downloadAndMuxAdaptiveYouTubeVideo;
  onAdaptiveFallback?: (reason: string) => void;
  checkFfmpeg?: () => Promise<boolean>;
  statfs?: (path: string) => Promise<StatFsResult>;
  lookupHost?: LookupHost;
  publicVerifyCa?: string;
  allowedPublicOrigins?: ReadonlySet<string>;
  signal?: AbortSignal;
};

// 保存する動画の上限。360p は timeoutMs 内（既定 10 秒）で保存できる 100MB、
// 720p は timeoutMs の 40% 予算に合わせて 50MB を上限とする。
const MAX_PERSIST_BYTES = 100 * 1000 * 1000;
const MAX_ADAPTIVE_PERSIST_BYTES = Math.floor(MAX_PERSIST_BYTES * 0.5);

function fallback(
  reason: string,
  evictedVideoIds: string[],
  googleVideoUrl?: string,
): PersistedYouTubeVideo {
  return {
    status: "fallback",
    reason,
    ...(googleVideoUrl ? { googleVideoUrl } : {}),
    evictedVideoIds,
  };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function persistYouTubeVideo(
  input: { videoId: string; videoUrl: string },
  options: PersistYouTubeVideoOptions,
): Promise<PersistedYouTubeVideo> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.videoId)) {
    return fallback("invalid_video_id", []);
  }
  const mediaUrl = youtubeVideoPublicUrl(
    options.publicBaseUrl,
    input.videoId,
    options.allowedPublicOrigins,
  );
  if (!mediaUrl) return fallback("invalid_public_base_url", []);

  const fetcher = options.fetcher ?? fetch;
  const finalPath = join(options.directory, `${input.videoId}.mp4`);
  const partPath = `${finalPath}.part`;
  const nowMs = options.now?.() ?? Date.now();
  const cacheMaxBytes = options.cacheMaxBytes ?? DEFAULT_CACHE_MAX_BYTES;
  const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const moveFile = options.moveFile ?? rename;
  const lookupHost: LookupHost =
    options.lookupHost ?? ((hostname) => dnsLookup(hostname, { all: true }));
  const baseResolver = options.mediaResolver ?? resolveYouTubeVideoMedia;
  const resolver: typeof resolveYouTubeVideoMedia = (url, resolverOptions) => (
    resolveYouTubeVideoMediaWithRetry(url, resolverOptions, { resolver: baseResolver })
  );
  const resolverOptions = {
    timeoutMs: options.timeoutMs,
    maxBytes: Number.MAX_SAFE_INTEGER,
    signal: options.signal,
  };
  const validateResolvedMedia = (
    resolved: Awaited<ReturnType<typeof resolveYouTubeVideoMedia>>,
  ): Awaited<ReturnType<typeof resolveYouTubeVideoMedia>> => {
    if (resolved.status === "ok" && !isGoogleVideoMediaUrl(resolved.mediaUrl)) {
      return { status: "fallback", reason: "invalid_google_url" };
    }
    return resolved;
  };
  const adaptiveResolver = options.adaptiveMediaResolver;
  const checkFfmpeg = options.checkFfmpeg ?? isFfmpegAvailable;
  const reportAdaptiveFallback = (reason: string): void => {
    console.warn(JSON.stringify({
      event: "youtube_adaptive_fallback",
      videoId: input.videoId,
      reason,
    }));
    options.onAdaptiveFallback?.(reason);
  };

  // 既存ファイルが無いときは整理とURL解決を並列化する。未処理の拒否にならないよう先に捕まえる。
  const cleanupPromise = cleanupYouTubeVideoCache({
    directory: options.directory,
    // 保存前は保持期限・中断残骸だけを整理する。容量退避はこの保存の公開確認後に
    // 行い、失敗した保存で既存動画を失わないようにする。容量の計算は
    // withYouTubeVideoCacheLock と公開確認中セットで並行保存を安全に扱う。
    cacheMaxBytes: Number.MAX_SAFE_INTEGER,
    retentionDays,
    now: () => nowMs,
    moveFile,
    removeFile: options.removeFile,
    commitEviction: options.commitEviction,
  });
  cleanupPromise.catch(() => undefined);

  const reuseExistingIfValid = async (
    evictedVideoIds: string[],
    resolveFallback?: () => ReturnType<typeof resolveYouTubeVideoMedia>,
  ): Promise<PersistedYouTubeVideo | undefined> => {
    const existingStat = await stat(finalPath).catch(() => null);
    if (!existingStat?.isFile()) {
      return undefined;
    }
    const verified = await verifyPublicVideo({
      mediaUrl,
      fetcher: options.fetcher,
      timeoutMs: options.timeoutMs,
      expectedSize: existingStat.size,
      lookupHost,
      signal: options.signal,
      publicVerifyCa: options.publicVerifyCa,
      allowedPublicOrigins: options.allowedPublicOrigins,
    });
    const resolveFallbackResult = async (reason: string): Promise<PersistedYouTubeVideo> => {
      const resolved = resolveFallback
        ? await resolveFallback()
        : validateResolvedMedia(await resolver(input.videoUrl, resolverOptions));
      return resolved.status === "ok"
        ? fallback(reason, evictedVideoIds, resolved.mediaUrl)
        : fallback(reason, evictedVideoIds);
    };
    if (verified.status === "cached") {
      // 公開確認の間に退避されていないか、キャッシュロック内で実体とサイズを確認する。
      const isStillIntact = await withYouTubeVideoCacheLock(async () => {
        const currentStat = await stat(finalPath).catch(() => null);
        return Boolean(currentStat?.isFile() && currentStat.size === existingStat.size);
      });
      if (!isStillIntact) {
        return resolveFallbackResult("cache_evicted_during_verify");
      }
      return { ...verified, evictedVideoIds };
    }
    return resolveFallbackResult(verified.reason);
  };

  let initialCleanup: { evictedVideoIds: string[] } | undefined;
  if (await pathExists(finalPath)) {
    initialCleanup = await cleanupPromise;
    const reused = await reuseExistingIfValid(initialCleanup.evictedVideoIds);
    if (reused) {
      return reused;
    }
  }

  // 360p URL 解決は必要になった時点（720p が使えない・失敗した時点）でのみ開始し、
  // 720p 成功時の不要な InnerTube 通信とノイズログを避ける。
  let mediaResolvePromise: ReturnType<typeof resolveYouTubeVideoMedia> | undefined;
  const getFallbackMedia = (): ReturnType<typeof resolveYouTubeVideoMedia> => {
    mediaResolvePromise ??= resolver(input.videoUrl, resolverOptions)
      .then(validateResolvedMedia)
      .catch(() => ({ status: "fallback" as const, reason: "inner_tube_error" }));
    return mediaResolvePromise;
  };
  const resolveFallbackUrl = async (): Promise<string | undefined> => {
    const resolved = await getFallbackMedia();
    return resolved.status === "ok" ? resolved.mediaUrl : undefined;
  };
  const adaptivePromise = resolveAdaptiveWithFfmpegCheck({
    videoUrl: input.videoUrl,
    timeoutMs: options.timeoutMs,
    maxBytes: Math.min(MAX_ADAPTIVE_PERSIST_BYTES, cacheMaxBytes),
    signal: options.signal,
    adaptiveResolver,
    checkFfmpeg,
  });

  const [settledCleanup, adaptiveResolved] = await Promise.all([
    initialCleanup ? Promise.resolve(initialCleanup) : cleanupPromise,
    adaptivePromise,
  ]);
  const evictedVideoIds = settledCleanup.evictedVideoIds;
  // cleanup 内の recoverEvictions で復旧された既存ファイルがあればそのまま再利用する。
  if (!initialCleanup) {
    const recoveredReuse = await reuseExistingIfValid(evictedVideoIds, getFallbackMedia);
    if (recoveredReuse) {
      return recoveredReuse;
    }
  }

  const getStatFs = options.statfs ?? nodeStatfs;
  const disk = await getStatFs(options.directory);
  const freeBytes = Number(disk.bavail) * Number(disk.bsize);

  const evaluateStoreCapacity = (
    incomingBytes: number,
    requiredDiskBytes: number,
  ): "video_exceeds_cache_capacity" | "insufficient_disk_space" | null => {
    if (incomingBytes > cacheMaxBytes) {
      return "video_exceeds_cache_capacity";
    }
    if (!Number.isFinite(freeBytes) || freeBytes < requiredDiskBytes + options.minFreeBytes) {
      return "insufficient_disk_space";
    }
    return null;
  };

  await rm(partPath, { force: true });
  let renamedToFinal = false;
  try {
    const partResult = await downloadYouTubeVideoPart({
      partPath,
      timeoutMs: options.timeoutMs,
      maxPersistBytes: MAX_PERSIST_BYTES,
      maxAdaptiveBytes: Math.min(MAX_ADAPTIVE_PERSIST_BYTES, cacheMaxBytes),
      adaptive: adaptiveResolved,
      resolveFallbackMedia: getFallbackMedia,
      fetcher,
      checkFfmpeg,
      adaptiveMuxer: options.adaptiveMuxer,
      onAdaptiveFallback: reportAdaptiveFallback,
      checkCapacity: (incoming, required) => evaluateStoreCapacity(incoming, required),
      isMp4ContentType,
      signal: options.signal,
    });
    if (partResult.status !== "ok") {
      return fallback(partResult.reason, evictedVideoIds, partResult.googleFallbackUrl);
    }
    const savedSize = partResult.sizeBytes;
    const capacityError = evaluateStoreCapacity(savedSize, savedSize);
    if (capacityError) {
      return fallback(capacityError, evictedVideoIds, await resolveFallbackUrl());
    }

    inFlightVerifyVideoIds.add(input.videoId);
    let verified: Awaited<ReturnType<typeof verifyPublicVideo>>;
    try {
      const renameResult = await withYouTubeVideoCacheLock(async () => {
        // 容量上限はダウンロード完了時の evaluateStoreCapacity で確認済みのため、
        // ロック内ではダウンロード中に減った空き容量だけを読み直す。
        const latestDisk = await getStatFs(options.directory);
        const latestFreeBytes = Number(latestDisk.bavail) * Number(latestDisk.bsize);
        // ダウンロード完了時点で .part がディスクを使っている。rename は容量を増やさないため、
        // 残りの空きが minFreeBytes を下回るかだけで判定する。
        if (!Number.isFinite(latestFreeBytes) || latestFreeBytes < options.minFreeBytes) {
          return { status: "fallback" as const, reason: "insufficient_disk_space" };
        }
        if ((await stat(partPath)).size !== savedSize) {
          return { status: "fallback" as const, reason: "incomplete_download" };
        }
        await rename(partPath, finalPath);
        renamedToFinal = true;
        return { status: "renamed" as const };
      });
      if (renameResult.status !== "renamed") {
        return fallback(renameResult.reason, evictedVideoIds, await resolveFallbackUrl());
      }

      // DNS 解決と公開確認の HTTP 通信はキャッシュロックの外で行い、他の保存や整理を待たせない。
      verified = await verifyPublicVideo({
        mediaUrl,
        fetcher: options.fetcher,
        timeoutMs: options.timeoutMs,
        expectedSize: savedSize,
        lookupHost,
        signal: options.signal,
        publicVerifyCa: options.publicVerifyCa,
        allowedPublicOrigins: options.allowedPublicOrigins,
      });
      if (verified.status !== "cached") {
        // 失敗した動画を削除し終えるまで容量退避の対象に戻さない。削除前に戻すと、
        // 並行する整理がこの動画を容量に数えて正常な動画を退避してしまうため。
        await withYouTubeVideoCacheLock(async () => {
          await rm(finalPath, { force: true }).catch(() => undefined);
          inFlightVerifyVideoIds.delete(input.videoId);
        });
        renamedToFinal = false;
        return fallback(verified.reason, evictedVideoIds, await resolveFallbackUrl());
      }
    } finally {
      // 公開確認が終わった動画は、成功・失敗にかかわらず容量退避の計算対象に戻す。
      inFlightVerifyVideoIds.delete(input.videoId);
    }

    const finalized = await withYouTubeVideoCacheLock(async () => {
      // 公開確認の間に別の保存が進んでいる可能性があるため、最新の一覧で容量超過分を退避する。
      const latestFiles = (await readCachedVideos(options.directory))
        .filter(
          (file) => file.videoId !== input.videoId && !inFlightVerifyVideoIds.has(file.videoId),
        );
      const latestPlan = planYouTubeVideoCacheCleanup(latestFiles, {
        nowMs,
        retentionDays,
        maxBytes: cacheMaxBytes,
        incomingBytes: savedSize,
      });
      // 別の並行保存がこの動画を退避している可能性があるため、返す前に実体とサイズを確認する。
      const isFinalIntact = async (): Promise<boolean> => {
        const finalStat = await stat(finalPath).catch(() => null);
        return Boolean(finalStat?.isFile() && finalStat.size === savedSize);
      };
      if (!(await isFinalIntact())) {
        renamedToFinal = false;
        return { status: "fallback" as const, reason: "cache_evicted_during_verify" };
      }
      try {
        const evicted = await evictVideos(
          latestFiles,
          latestPlan.evictedVideoIds,
          moveFile,
          options.removeFile,
          options.commitEviction,
        );
        return { status: "cached" as const, verified, evicted };
      } catch {
        await rm(finalPath, { force: true }).catch(() => undefined);
        renamedToFinal = false;
        return { status: "fallback" as const, reason: "cache_eviction_error" };
      }
    });
    if (finalized.status === "cached") {
      evictedVideoIds.push(...finalized.evicted);
      return { ...finalized.verified, evictedVideoIds };
    }
    return fallback(finalized.reason, evictedVideoIds, await resolveFallbackUrl());
  } catch {
    if (renamedToFinal) {
      await withYouTubeVideoCacheLock(async () => {
        await rm(finalPath, { force: true }).catch(() => undefined);
      });
    }
    return fallback("download_error", evictedVideoIds, await resolveFallbackUrl());
  } finally {
    await rm(partPath, { force: true }).catch(() => undefined);
  }
}
