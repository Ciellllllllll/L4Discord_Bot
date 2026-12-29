import {
  cleanupYouTubeVideoCacheViaWorker,
  persistYouTubeVideoViaWorker,
  type PersistedYouTubeVideo,
  type YouTubeVideoCacheCleanupResult,
} from "./mediaWorkerClient.js";

// YouTube 動画キャッシュの保存と整理は media-worker が行い、Bot は接続先と設定を渡すだけにする。

export type { PersistedYouTubeVideo, YouTubeVideoCacheCleanupResult } from "./mediaWorkerClient.js";

export type PersistYouTubeVideoOptions = {
  publicBaseUrl: string;
  timeoutMs: number;
  minFreeBytes: number;
  cacheMaxBytes?: number;
  retentionDays?: number;
  /** テスト用。省略時は起動時に設定した media-worker の接続先を使う */
  baseUrl?: string;
  /** テスト用。省略時はグローバルの fetch を使う */
  fetcher?: typeof fetch;
};

export type YouTubeVideoCacheCleanupOptions = {
  cacheMaxBytes?: number;
  retentionDays?: number;
  /** テスト用。省略時は起動時に設定した media-worker の接続先を使う */
  baseUrl?: string;
  /** テスト用。省略時はグローバルの fetch を使う */
  fetcher?: typeof fetch;
};

export function youtubeVideoPublicUrl(baseUrl: string, videoId: string): string | null {
  try {
    const base = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
    if (base.protocol !== "https:") return null;
    return new URL(`${encodeURIComponent(videoId)}.mp4`, base).toString();
  } catch {
    return null;
  }
}

export async function cleanupYouTubeVideoCache(
  options: YouTubeVideoCacheCleanupOptions = {},
): Promise<YouTubeVideoCacheCleanupResult> {
  return await cleanupYouTubeVideoCacheViaWorker({
    ...(options.cacheMaxBytes !== undefined ? { cacheMaxBytes: options.cacheMaxBytes } : {}),
    ...(options.retentionDays !== undefined ? { retentionDays: options.retentionDays } : {}),
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetcher !== undefined ? { fetcher: options.fetcher } : {}),
  });
}

export async function persistYouTubeVideo(
  input: { videoId: string; videoUrl: string },
  options: PersistYouTubeVideoOptions,
): Promise<PersistedYouTubeVideo> {
  return await persistYouTubeVideoViaWorker(input, {
    publicBaseUrl: options.publicBaseUrl,
    timeoutMs: options.timeoutMs,
    minFreeBytes: options.minFreeBytes,
    ...(options.cacheMaxBytes !== undefined ? { cacheMaxBytes: options.cacheMaxBytes } : {}),
    ...(options.retentionDays !== undefined ? { retentionDays: options.retentionDays } : {}),
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetcher !== undefined ? { fetcher: options.fetcher } : {}),
  });
}
