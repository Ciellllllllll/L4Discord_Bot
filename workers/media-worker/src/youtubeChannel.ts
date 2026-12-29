import { Innertube } from "youtubei.js";
import {
  createYouTubeTimeout,
  installJavaScriptEvaluator,
  withTimeout,
  YOUTUBE_CLIENT_INIT_TIMEOUT_MS,
} from "./youtubeMedia.js";
import {
  createYouTubeFetch,
  DEFAULT_INIT_REQUEST_TIMEOUT_MS,
  runWithYouTubeInitRequestSignal,
  runWithYouTubeRequestSignal,
} from "./youtubeRequestSignal.js";

const DEFAULT_TIMEOUT_MS = 10_000;
/** 使い回すクライアントを作り直す間隔（訪問者情報の期限切れに備える） */
const CLIENT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const channelFetch = createYouTubeFetch();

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

// 別の呼び出しが作った新しい共有クライアントを残し、失敗したものだけを破棄する。
function resetClientIfSame(expectedPromise: Promise<Innertube> | undefined): void {
  if (expectedPromise && clientCache?.promise === expectedPromise) {
    clientCache = undefined;
  }
}

// 共有クライアントの生成は呼び出し元の期限から切り離し、専用の初期化タイムアウトで行う。
// 初期化タイムアウトはテストから短い値で試せるように引数で受け取る。
export async function createYouTubeChannelClient(
  initTimeoutMs: number = YOUTUBE_CLIENT_INIT_TIMEOUT_MS,
  initRequestTimeoutMs: number = DEFAULT_INIT_REQUEST_TIMEOUT_MS,
): Promise<Innertube> {
  installJavaScriptEvaluator();
  const initSignal = AbortSignal.timeout(initTimeoutMs);
  return await withTimeout(
    runWithYouTubeInitRequestSignal(
      initSignal,
      initRequestTimeoutMs,
      () => Innertube.create({
        // 投稿時期を "4 hours ago" の形で受け取って解釈するため英語にする
        lang: "en",
        location: "US",
        retrieve_player: false,
        fetch: channelFetch,
      }),
    ),
    initSignal,
  );
}

function getClient(initRequestTimeoutMs?: number): Promise<Innertube> {
  if (clientCache && Date.now() - clientCache.createdAt < CLIENT_MAX_AGE_MS) {
    return clientCache.promise;
  }
  const promise = createYouTubeChannelClient(
    YOUTUBE_CLIENT_INIT_TIMEOUT_MS,
    initRequestTimeoutMs,
  );
  clientCache = { promise, createdAt: Date.now() };
  promise.catch(() => {
    resetClientIfSame(promise);
  });
  return promise;
}

/** ログインしていない視聴者が、一般公開された本編を今再生できる場合だけ true を返す。 */
export async function isYouTubeVideoPubliclyPlayable(
  videoId: string,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    /** 初期化中の通信 1 本ごとの期限（テストから短い値で試せるように受け取る） */
    initRequestTimeoutMs?: number;
    getInfo?: Innertube["getBasicInfo"];
    clientFactory?: () => Promise<Pick<Innertube, "getBasicInfo">>;
  } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeout = createYouTubeTimeout(timeoutMs, options.signal);
  const getInfo = options.getInfo;
  // 動画ごとの取得エラーでは、チャンネル用の共有クライアント（6時間の期限付き）を捨てずに再利用する。
  try {
    let info;
    if (getInfo) {
      info = await runWithYouTubeRequestSignal(timeout.signal, () => withTimeout(
        (async () => await getInfo(videoId))(),
        timeout.signal,
      ));
    } else {
      const clientPromise = options.clientFactory
        ? options.clientFactory()
        : getClient(options.initRequestTimeoutMs);
      const client = await withTimeout(clientPromise, timeout.signal);
      info = await runWithYouTubeRequestSignal(timeout.signal, () => withTimeout(
        (async () => await client.getBasicInfo(videoId))(),
        timeout.signal,
      ));
    }
    return info.playability_status?.status === "OK"
      && info.basic_info.is_private === false
      && info.basic_info.is_unlisted === false
      && !info.basic_info.is_upcoming;
  } finally {
    timeout.clear();
  }
}

/** 代替手段：youtubei.js でチャンネルの「動画」タブの一覧を新しい順に取得する。 */
export async function fetchYouTubeChannelVideos(
  channelId: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<YouTubeChannelVideosResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeout = createYouTubeTimeout(timeoutMs, options.signal);
  const clientPromise = getClient();
  try {
    const client = await withTimeout(clientPromise, timeout.signal);
    const { channelTitle, videos } = await runWithYouTubeRequestSignal(
      timeout.signal,
      () => withTimeout(
        (async () => {
          const channel = await client.getChannel(channelId);
          const tab = await channel.getVideos();
          return {
            channelTitle: nodeText(channel.metadata?.title),
            videos: normalizeYouTubeChannelVideos(tab.videos as unknown[]),
          };
        })(),
        timeout.signal,
      ),
    );
    if (!channelTitle) {
      return { ok: false, error: "代替手段でチャンネル名を取得できませんでした。" };
    }
    return { ok: true, channelTitle, videos };
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
    // 呼び出し元の期限切れはクライアント自体の故障ではないため、共有クライアントは残す。
    // それ以外の取得エラーでは、自分が使ったクライアントがまだ共有中の場合だけ次回作り直す。
    if (!timedOut) {
      resetClientIfSame(clientPromise);
    }
    return {
      ok: false,
      error: timedOut ? "代替手段での取得がタイムアウトしました。" : "代替手段での取得に失敗しました。",
    };
  } finally {
    timeout.clear();
  }
}
