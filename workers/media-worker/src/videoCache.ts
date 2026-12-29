import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { access, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

export type YouTubeVideoCacheFile = {
  videoId: string;
  size: number;
  mtimeMs: number;
};

export const DEFAULT_CACHE_MAX_BYTES = 20 * 1024 * 1024 * 1024;
export const DEFAULT_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_PART_MS = 60 * 60 * 1000;

export type YouTubeVideoCacheCleanupOptions = {
  directory: string;
  cacheMaxBytes?: number;
  retentionDays?: number;
  now?: () => number;
  moveFile?: (fromPath: string, toPath: string) => Promise<void>;
  removeFile?: (path: string) => Promise<void>;
  commitEviction?: (markerPath: string) => Promise<void>;
};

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
  for (const file of [...retained].sort(
    (a, b) => a.mtimeMs - b.mtimeMs || a.videoId.localeCompare(b.videoId),
  )) {
    if (totalBytes <= options.maxBytes) {
      break;
    }
    totalBytes -= file.size;
    evictedVideoIds.push(file.videoId);
  }
  return { canStore: totalBytes <= options.maxBytes, evictedVideoIds };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export type CachedFile = YouTubeVideoCacheFile & { path: string };

export async function readCachedVideos(directory: string): Promise<CachedFile[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    if (!entry.isFile() || !entry.name.endsWith(".mp4")) {
      return null;
    }
    const path = join(directory, entry.name);
    const metadata = await stat(path).catch(() => null);
    if (!metadata?.isFile()) {
      return null;
    }
    return {
      videoId: entry.name.slice(0, -4),
      size: metadata.size,
      mtimeMs: metadata.mtimeMs,
      path,
    };
  }));
  return files.filter((file): file is CachedFile => file !== null);
}

async function removeStaleParts(directory: string, nowMs: number): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  await Promise.all(entries.map(async (entry) => {
    if (!entry.isFile() || !entry.name.endsWith(".part")) {
      return;
    }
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
    if (!match) {
      return;
    }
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
      await rm(join(directory, `.eviction-${token}.committed`), { force: true })
        .catch(() => undefined);
    }
  }));
}

export async function evictVideos(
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
    if (!originalPath) {
      continue;
    }
    const stagedPath = join(dirname(originalPath), `.restore-${token}-${videoId}`);
    try {
      await moveFile(originalPath, stagedPath);
      staged.push({ originalPath, stagedPath });
    } catch (error) {
      await Promise.all(staged.reverse().map(
        ({ originalPath: rollbackPath, stagedPath: rollbackStagedPath }) =>
          moveFile(rollbackStagedPath, rollbackPath).catch(() => undefined),
      ));
      throw error;
    }
  }
  if (staged.length === 0) {
    return [];
  }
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
  if (removed.every(Boolean)) {
    await rm(markerPath, { force: true }).catch(() => undefined);
  }
  return videoIds.filter((videoId) => pathsByVideoId.has(videoId));
}

// 公開確認中の動画。確認に失敗して削除される可能性がある間は、容量退避の計算から除外する。
export const inFlightVerifyVideoIds = new Set<string>();

let cacheLockTail: Promise<void> = Promise.resolve();

// recoverEvictions と退避処理をプロセス内で直列に実行する。
// 別 videoId の保存やキャッシュ整理と並行すると、退避途中の .restore-* を
// 復旧処理が元に戻してしまうため、1本のキューを通す。
export async function withYouTubeVideoCacheLock<T>(task: () => Promise<T>): Promise<T> {
  const previous = cacheLockTail;
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  cacheLockTail = tail;
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (cacheLockTail === tail) {
      cacheLockTail = Promise.resolve();
    }
  }
}

export async function cleanupYouTubeVideoCache(
  options: YouTubeVideoCacheCleanupOptions,
): Promise<{ evictedVideoIds: string[] }> {
  return await withYouTubeVideoCacheLock(async () => {
    const nowMs = options.now?.() ?? Date.now();
    const cacheMaxBytes = options.cacheMaxBytes ?? DEFAULT_CACHE_MAX_BYTES;
    const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
    const moveFile = options.moveFile ?? rename;
    await mkdir(options.directory, { recursive: true });
    await recoverEvictions(options.directory, moveFile);
    await removeStaleParts(options.directory, nowMs);
    const files = (await readCachedVideos(options.directory))
      .filter((file) => !inFlightVerifyVideoIds.has(file.videoId));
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
  });
}
