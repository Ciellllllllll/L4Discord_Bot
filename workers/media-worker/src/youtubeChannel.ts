import { Innertube } from "youtubei.js";
import { installJavaScriptEvaluator } from "./youtubeMedia.js";

const DEFAULT_TIMEOUT_MS = 10_000;
/** 使い回すクライアントを作り直す間隔（訪問者情報の期限切れに備える） */
const CLIENT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export type YouTubeChannelVideo = {
  videoId: string;
  title: string;
  /** "4 hours ago" などの投稿時期の表記 */
  publishedText?: string;
  thumbnailUrl?: string;
};

export type YouTubeChannelVideosResult =
  | { ok: true; channelTitle: string; videos: YouTubeChannelVideo[] }
  | { ok: false; error: string };

function nodeText(value: unknown): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (value && typeof value === "object" && typeof (value as { toString?: unknown }).toString === "function") {
    const text = String(value);
    return text === "[object Object]" ? "" : text.trim();
  }
  return "";
}

function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  try {
    return new URL(value).protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** 構造の決まっていない youtubei.js のノードから、パスをたどって値を取り出す（配列は数値のキーで指定する）。 */
function pick(value: unknown, ...path: Array<string | number>): unknown {
  let current = value;
  for (const key of path) {
    if (!current || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string | number, unknown>)[key];
  }
  return current;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** youtubei.js の「動画」タブの項目（新しいレイアウトの LockupView と、従来の Video 系）を共通の形にする。 */
export function normalizeYouTubeChannelVideos(nodes: readonly unknown[]): YouTubeChannelVideo[] {
  const videos: YouTubeChannelVideo[] = [];
  for (const node of nodes) {
    if (!node || typeof node !== "object") {
      continue;
    }
    let video: YouTubeChannelVideo | undefined;
    if (pick(node, "type") === "LockupView") {
      const videoId = pick(node, "content_id");
      if (pick(node, "content_type") !== "VIDEO" || typeof videoId !== "string") {
        continue;
      }
      const parts = asArray(pick(node, "metadata", "metadata", "metadata_rows"))
        .flatMap((row) => asArray(pick(row, "metadata_parts")))
        .map((part) => nodeText(pick(part, "text")));
      const publishedText = parts.find((part) => /\bago\b/i.test(part));
      const thumbnailUrl = httpsUrl(pick(node, "content_image", "image", 0, "url"));
      video = {
        videoId,
        title: nodeText(pick(node, "metadata", "title")),
        ...(publishedText ? { publishedText } : {}),
        ...(thumbnailUrl ? { thumbnailUrl } : {}),
      };
    } else {
      const id = pick(node, "id") ?? pick(node, "video_id");
      if (typeof id !== "string") {
        continue;
      }
      const publishedText = nodeText(pick(node, "published"));
      const thumbnailUrl = httpsUrl(pick(node, "thumbnails", 0, "url"));
      video = {
        videoId: id,
        title: nodeText(pick(node, "title")),
        ...(publishedText ? { publishedText } : {}),
        ...(thumbnailUrl ? { thumbnailUrl } : {}),
      };
    }
    if (video.videoId && video.title) {
      videos.push(video);
    }
  }
  return videos;
}

let clientCache: { promise: Promise<Innertube>; createdAt: number } | undefined;

function getClient(timeoutMs: number): Promise<Innertube> {
  if (clientCache && Date.now() - clientCache.createdAt < CLIENT_MAX_AGE_MS) {
    return clientCache.promise;
  }
  installJavaScriptEvaluator();
  const promise = Innertube.create({
    // 投稿時期を "4 hours ago" の形で受け取って解釈するため英語にする
    lang: "en",
    location: "US",
    retrieve_player: false,
    fetch: (input, init) => fetch(input, {
      ...init,
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(init?.signal ? [init.signal] : [])]),
    }),
  });
  clientCache = { promise, createdAt: Date.now() };
  promise.catch(() => {
    if (clientCache?.promise === promise) {
      clientCache = undefined;
    }
  });
  return promise;
}

/** ログインしていない視聴者が、一般公開された本編を今再生できる場合だけ true を返す。 */
export async function isYouTubeVideoPubliclyPlayable(
  videoId: string,
  options: { timeoutMs?: number; getInfo?: Innertube["getBasicInfo"] } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const getInfo = options.getInfo ?? (async (id: string) => (await getClient(timeoutMs)).getBasicInfo(id));
  const info = await getInfo(videoId);
  return info.playability_status?.status === "OK"
    && info.basic_info.is_private === false
    && info.basic_info.is_unlisted === false
    && !info.basic_info.is_upcoming;
}

/** 代替手段：youtubei.js でチャンネルの「動画」タブの一覧を新しい順に取得する。 */
export async function fetchYouTubeChannelVideos(
  channelId: string,
  options: { timeoutMs?: number } = {},
): Promise<YouTubeChannelVideosResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    const client = await getClient(timeoutMs);
    const channel = await client.getChannel(channelId);
    const tab = await channel.getVideos();
    const channelTitle = nodeText(channel.metadata?.title);
    if (!channelTitle) {
      return { ok: false, error: "代替手段でチャンネル名を取得できませんでした。" };
    }
    return { ok: true, channelTitle, videos: normalizeYouTubeChannelVideos(tab.videos as unknown[]) };
  } catch (error) {
    // 壊れたクライアントを使い続けないよう、次回は作り直す
    clientCache = undefined;
    const timedOut = error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
    return {
      ok: false,
      error: timedOut ? "代替手段での取得がタイムアウトしました。" : "代替手段での取得に失敗しました。",
    };
  }
}
