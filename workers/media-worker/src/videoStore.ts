import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { access, mkdir, open, readdir, rename, rm, stat, statfs as nodeStatfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  downloadAndMuxAdaptiveYouTubeVideo,
  downloadYouTubeVideoPart,
  isFfmpegAvailable,
  resolveAdaptiveWithFfmpegCheck,
} from "./youtubeAdaptiveMux.js";
import type { resolveYouTubeAdaptiveVideoMedia } from "./youtubeAdaptiveMedia.js";
import { isGoogleVideoMediaUrl, resolveYouTubeVideoMedia, resolveYouTubeVideoMediaWithRetry } from "./youtubeMedia.js";

export type PersistedYouTubeVideo =
  | { status: "cached"; mediaUrl: string; evictedVideoIds: string[] }
  | { status: "fallback"; reason: string; googleVideoUrl?: string; evictedVideoIds: string[] };

export type YouTubeVideoCacheFile = {
  videoId: string;
  size: number;
  mtimeMs: number;
};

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
  signal?: AbortSignal;
};

export type YouTubeVideoCacheCleanupOptions = Pick<
  PersistYouTubeVideoOptions,
  "directory" | "cacheMaxBytes" | "retentionDays" | "now" | "moveFile" | "removeFile" | "commitEviction"
>;

const DEFAULT_CACHE_MAX_BYTES = 20 * 1024 * 1024 * 1024;
const DEFAULT_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_PART_MS = 60 * 60 * 1000;
// 保存する動画の上限。360p は timeoutMs 内（既定 10 秒）で保存できる 100MB、
// 720p は timeoutMs の 40% 予算に合わせて 50MB を上限とする。
const MAX_PERSIST_BYTES = 100 * 1000 * 1000;
const MAX_ADAPTIVE_PERSIST_BYTES = Math.floor(MAX_PERSIST_BYTES * 0.5);

export function planYouTubeVideoCacheCleanup(
  files: readonly YouTubeVideoCacheFile[],
  options: { nowMs: number; retentionDays: number; maxBytes: number; incomingBytes: number },
): { canStore: boolean; evictedVideoIds: string[] } {
  const expiryMs = options.nowMs - options.retentionDays * DAY_MS;
  const expired = files.filter((file) => file.mtimeMs <= expiryMs);
  const retained = files.filter((file) => file.mtimeMs > expiryMs);
  if (options.incomingBytes > options.maxBytes) {
    return { canStore: false, evictedVideoIds: expired.map((file) => file.videoId) };
  }

  let totalBytes = retained.reduce((total, file) => total + file.size, options.incomingBytes);
  const evictedVideoIds = expired.map((file) => file.videoId);
  for (const file of [...retained].sort((a, b) => a.mtimeMs - b.mtimeMs || a.videoId.localeCompare(b.videoId))) {
    if (totalBytes <= options.maxBytes) break;
    totalBytes -= file.size;
    evictedVideoIds.push(file.videoId);
  }
  return { canStore: totalBytes <= options.maxBytes, evictedVideoIds };
}

export function youtubeVideoPublicUrl(baseUrl: string, videoId: string): string | null {
  try {
    const base = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
    if (base.protocol !== "https:") return null;
    return new URL(`${encodeURIComponent(videoId)}.mp4`, base).toString();
  } catch {
    return null;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

type CachedFile = YouTubeVideoCacheFile & { path: string };

async function readCachedVideos(directory: string): Promise<CachedFile[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    if (!entry.isFile() || !entry.name.endsWith(".mp4")) return null;
    const path = join(directory, entry.name);
    const metadata = await stat(path).catch(() => null);
    if (!metadata?.isFile()) return null;
    return { videoId: entry.name.slice(0, -4), size: metadata.size, mtimeMs: metadata.mtimeMs, path };
  }));
  return files.filter((file): file is CachedFile => file !== null);
}

async function removeStaleParts(directory: string, nowMs: number): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  await Promise.all(entries.map(async (entry) => {
    if (!entry.isFile() || !entry.name.endsWith(".part")) return;
    const path = join(directory, entry.name);
    const metadata = await stat(path).catch(() => null);
    if (metadata?.isFile() && metadata.mtimeMs <= nowMs - STALE_PART_MS) {
      await rm(path, { force: true });
    }
  }));
}

async function createEvictionMarker(markerPath: string): Promise<void> {
  const marker = await open(markerPath, "wx");
  await marker.close();
}

const restoreName = /^\.restore-([0-9a-f-]{36})-(.+)$/;
const markerName = /^\.eviction-([0-9a-f-]{36})\.committed$/;

async function recoverEvictions(
  directory: string,
  moveFile: (fromPath: string, toPath: string) => Promise<void>,
): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  const committed = new Set(entries.flatMap((entry) => {
    const match = entry.isFile() ? markerName.exec(entry.name) : null;
    return match ? [match[1]] : [];
  }));
  await Promise.all(entries.map(async (entry) => {
    const match = entry.isFile() ? restoreName.exec(entry.name) : null;
    if (!match) return;
    const stagedPath = join(directory, entry.name);
    if (committed.has(match[1])) {
      await rm(stagedPath, { force: true }).catch(() => undefined);
      return;
    }
    const originalPath = join(directory, `${match[2]}.mp4`);
    if (await pathExists(originalPath)) {
      await rm(stagedPath, { force: true }).catch(() => undefined);
    } else {
      await moveFile(stagedPath, originalPath).catch(() => undefined);
    }
  }));
  const remaining = await readdir(directory);
  await Promise.all([...committed].map(async (token) => {
    if (!remaining.some((name) => name.startsWith(`.restore-${token}-`))) {
      await rm(join(directory, `.eviction-${token}.committed`), { force: true }).catch(() => undefined);
    }
  }));
}

async function evictVideos(
  files: readonly CachedFile[],
  videoIds: readonly string[],
  moveFile: (fromPath: string, toPath: string) => Promise<void> = rename,
  removeFile: (path: string) => Promise<void> = (path) => rm(path, { force: true }),
  commitEviction: (markerPath: string) => Promise<void> = createEvictionMarker,
): Promise<string[]> {
  const pathsByVideoId = new Map(files.map((file) => [file.videoId, file.path]));
  const staged: Array<{ originalPath: string; stagedPath: string }> = [];
  const token = randomUUID();
  for (const videoId of videoIds) {
    const originalPath = pathsByVideoId.get(videoId);
    if (!originalPath) continue;
    const stagedPath = join(dirname(originalPath), `.restore-${token}-${videoId}`);
    try {
      await moveFile(originalPath, stagedPath);
      staged.push({ originalPath, stagedPath });
    } catch (error) {
      await Promise.all(staged.reverse().map(({ originalPath: rollbackPath, stagedPath: rollbackStagedPath }) =>
        moveFile(rollbackStagedPath, rollbackPath).catch(() => undefined),
      ));
      throw error;
    }
  }
  if (staged.length === 0) return [];
  const markerPath = join(dirname(staged[0].originalPath), `.eviction-${token}.committed`);
  try {
    await commitEviction(markerPath);
  } catch (error) {
    await Promise.all(staged.reverse().map(({ originalPath, stagedPath }) =>
      moveFile(stagedPath, originalPath).catch(() => undefined),
    ));
    throw error;
  }
  const removed = await Promise.all(staged.map(async ({ stagedPath }) => {
    try {
      await removeFile(stagedPath);
      return true;
    } catch {
      return false;
    }
  }));
  if (removed.every(Boolean)) await rm(markerPath, { force: true }).catch(() => undefined);
  return videoIds.filter((videoId) => pathsByVideoId.has(videoId));
}

export async function cleanupYouTubeVideoCache(
  options: YouTubeVideoCacheCleanupOptions,
): Promise<{ evictedVideoIds: string[] }> {
  const nowMs = options.now?.() ?? Date.now();
  const cacheMaxBytes = options.cacheMaxBytes ?? DEFAULT_CACHE_MAX_BYTES;
  const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const moveFile = options.moveFile ?? rename;
  await mkdir(options.directory, { recursive: true });
  await recoverEvictions(options.directory, moveFile);
  await removeStaleParts(options.directory, nowMs);
  const files = await readCachedVideos(options.directory);
  const plan = planYouTubeVideoCacheCleanup(files, {
    nowMs,
    retentionDays,
    maxBytes: cacheMaxBytes,
    incomingBytes: 0,
  });
  return {
    evictedVideoIds: await evictVideos(
      files,
      plan.evictedVideoIds,
      moveFile,
      options.removeFile,
      options.commitEviction,
    ),
  };
}

function fallback(reason: string, evictedVideoIds: string[], googleVideoUrl?: string): PersistedYouTubeVideo {
  return { status: "fallback", reason, ...(googleVideoUrl ? { googleVideoUrl } : {}), evictedVideoIds };
}

function isMp4ContentType(contentType: string | null): boolean {
  return contentType?.split(";", 1)[0].trim().toLowerCase() === "video/mp4";
}

async function fetchWithTimeout(
  fetcher: typeof fetch,
  input: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = parentSignal ? AbortSignal.any([timeoutSignal, parentSignal]) : timeoutSignal;
  return fetcher(input, { ...init, signal });
}

async function verifyPublicVideo(
  mediaUrl: string,
  fetcher: typeof fetch,
  timeoutMs: number,
  expectedSize: number,
  signal?: AbortSignal,
): Promise<{ status: "cached"; mediaUrl: string } | { status: "fallback"; reason: string }> {
  // HEAD と先頭1バイトの Range 確認を並列に送り、公開確認の往復を1回分に短縮する。
  const [headResult, rangeResult] = await Promise.allSettled([
    fetchWithTimeout(fetcher, mediaUrl, { method: "HEAD" }, timeoutMs, signal),
    fetchWithTimeout(fetcher, mediaUrl, { headers: { Range: "bytes=0-0" } }, timeoutMs, signal),
  ]);
  const cancelSettled = async (result: PromiseSettledResult<Response>): Promise<void> => {
    if (result.status === "fulfilled") {
      await result.value.body?.cancel().catch(() => undefined);
    }
  };
  if (headResult.status === "rejected") {
    await cancelSettled(rangeResult);
    return { status: "fallback", reason: "public_unavailable" };
  }
  const head = headResult.value;
  await head.body?.cancel().catch(() => undefined);
  if (!head.ok) {
    await cancelSettled(rangeResult);
    return { status: "fallback", reason: `public_http_${head.status}` };
  }
  if (!isMp4ContentType(head.headers.get("content-type"))) {
    await cancelSettled(rangeResult);
    return { status: "fallback", reason: "invalid_public_content_type" };
  }
  if (head.headers.get("accept-ranges")?.toLowerCase() !== "bytes") {
    await cancelSettled(rangeResult);
    return { status: "fallback", reason: "public_byte_ranges_unavailable" };
  }
  if (rangeResult.status === "rejected") {
    return { status: "fallback", reason: "public_range_unavailable" };
  }
  const range = rangeResult.value;
  await range.body?.cancel().catch(() => undefined);
  if (range.status !== 206) return { status: "fallback", reason: `public_range_http_${range.status}` };
  if (!isMp4ContentType(range.headers.get("content-type"))) {
    return { status: "fallback", reason: "invalid_public_content_type" };
  }
  const match = /^bytes 0-0\/([1-9]\d*)$/i.exec(range.headers.get("content-range")?.trim() ?? "");
  const total = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(total) || total <= 0) {
    return { status: "fallback", reason: "invalid_public_content_range" };
  }
  if (total !== expectedSize) return { status: "fallback", reason: "public_size_mismatch" };
  return { status: "cached", mediaUrl };
}

export async function persistYouTubeVideo(
  input: { videoId: string; videoUrl: string },
  options: PersistYouTubeVideoOptions,
): Promise<PersistedYouTubeVideo> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.videoId)) {
    return fallback("invalid_video_id", []);
  }
  const mediaUrl = youtubeVideoPublicUrl(options.publicBaseUrl, input.videoId);
  if (!mediaUrl) return fallback("invalid_public_base_url", []);

  const fetcher = options.fetcher ?? fetch;
  const finalPath = join(options.directory, `${input.videoId}.mp4`);
  const partPath = `${finalPath}.part`;
  const nowMs = options.now?.() ?? Date.now();
  const cacheMaxBytes = options.cacheMaxBytes ?? DEFAULT_CACHE_MAX_BYTES;
  const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const moveFile = options.moveFile ?? rename;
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
    // 保存前は保持期限・中断残骸だけを整理する。容量evictionは新規動画の
    // 公開確認後に限り、失敗した保存で既存動画を失わないようにする。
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
    const verified = await verifyPublicVideo(
      mediaUrl,
      fetcher,
      options.timeoutMs,
      existingStat.size,
      options.signal,
    );
    if (verified.status === "cached") {
      return { ...verified, evictedVideoIds };
    }
    const resolved = resolveFallback
      ? await resolveFallback()
      : validateResolvedMedia(await resolver(input.videoUrl, resolverOptions));
    return resolved.status === "ok"
      ? fallback(verified.reason, evictedVideoIds, resolved.mediaUrl)
      : fallback(verified.reason, evictedVideoIds);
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
  const [cachedFiles, disk] = await Promise.all([
    readCachedVideos(options.directory),
    getStatFs(options.directory),
  ]);
  const freeBytes = Number(disk.bavail) * Number(disk.bsize);

  const evaluateStoreCapacity = (incomingBytes: number, requiredDiskBytes: number) => {
    const plan = planYouTubeVideoCacheCleanup(cachedFiles, {
      nowMs, retentionDays, maxBytes: cacheMaxBytes, incomingBytes,
    });
    if (!plan.canStore) {
      return { plan, error: "video_exceeds_cache_capacity" as const };
    }
    if (!Number.isFinite(freeBytes) || freeBytes < requiredDiskBytes + options.minFreeBytes) {
      return { plan, error: "insufficient_disk_space" as const };
    }
    return { plan, error: null };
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
      checkCapacity: (incoming, required) => evaluateStoreCapacity(incoming, required).error,
      isMp4ContentType,
      signal: options.signal,
    });
    if (partResult.status !== "ok") {
      return fallback(partResult.reason, evictedVideoIds, partResult.googleFallbackUrl);
    }
    const savedSize = partResult.sizeBytes;
    const { plan: capacityPlan, error: capacityError } = evaluateStoreCapacity(savedSize, savedSize);
    if (capacityError) {
      return fallback(capacityError, evictedVideoIds, await resolveFallbackUrl());
    }

    if ((await stat(partPath)).size !== savedSize) {
      return fallback("incomplete_download", evictedVideoIds, await resolveFallbackUrl());
    }
    await rename(partPath, finalPath);
    renamedToFinal = true;

    const verified = await verifyPublicVideo(
      mediaUrl,
      fetcher,
      options.timeoutMs,
      savedSize,
      options.signal,
    );
    if (verified.status === "cached") {
      try {
        evictedVideoIds.push(...await evictVideos(
          cachedFiles,
          capacityPlan.evictedVideoIds,
          moveFile,
          options.removeFile,
          options.commitEviction,
        ));
        return { ...verified, evictedVideoIds };
      } catch {
        await rm(finalPath, { force: true }).catch(() => undefined);
        return fallback("cache_eviction_error", evictedVideoIds, await resolveFallbackUrl());
      }
    }
    await rm(finalPath, { force: true }).catch(() => undefined);
    return fallback(verified.reason, evictedVideoIds, await resolveFallbackUrl());
  } catch {
    if (renamedToFinal) {
      await rm(finalPath, { force: true }).catch(() => undefined);
    }
    return fallback("download_error", evictedVideoIds, await resolveFallbackUrl());
  } finally {
    await rm(partPath, { force: true }).catch(() => undefined);
  }
}
