import { ClientType, Innertube } from "youtubei.js";
import {
  createYouTubeTimeout,
  extractYouTubeVideoId,
  installJavaScriptEvaluator,
  isGoogleVideoMediaUrl,
  numberValue,
  withTimeout,
  YOUTUBE_CLIENT_INIT_TIMEOUT_MS,
} from "./youtubeMedia.js";
import {
  createYouTubeFetch,
  DEFAULT_INIT_REQUEST_TIMEOUT_MS,
  runWithYouTubeInitRequestSignal,
  runWithYouTubeRequestSignal,
} from "./youtubeRequestSignal.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const adaptiveFetch = createYouTubeFetch();
const MAX_ADAPTIVE_SHORT_SIDE = 720;
const ADAPTIVE_MUX_OVERHEAD_BYTES = 2 * 1024 * 1024;

export type ResolveYouTubeAdaptiveMediaResult =
  | {
      status: "ok";
      videoUrl: string;
      videoBytes: number;
      audioUrl: string;
      audioBytes: number;
      shortSide: number;
    }
  | { status: "fallback"; reason: string };

export type YouTubeAdaptiveClient = {
  getBasicInfo: (videoId: string) => Promise<{
    streaming_data?: {
      adaptive_formats?: Array<{
        url?: string;
        mime_type?: string;
        width?: number;
        height?: number;
        bitrate?: number;
        has_video?: boolean;
        has_audio?: boolean;
        content_length?: number;
        audio_track?: { audio_is_default?: boolean };
        is_original?: boolean;
        is_dubbed?: boolean;
        is_auto_dubbed?: boolean;
        is_descriptive?: boolean;
      }>;
    };
  }>;
};

let adaptiveClientPromise: Promise<YouTubeAdaptiveClient> | undefined;

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

function resetAdaptiveClientIfSame(expected: Promise<YouTubeAdaptiveClient> | undefined): void {
  if (expected && adaptiveClientPromise === expected) {
    adaptiveClientPromise = undefined;
  }
}

// 高画質（720p）の映像・音声分離ストリーム取得用。JSプレイヤー評価が不要な IOS クライアントを使う。
// 共有クライアントの生成は呼び出し元の信号から独立した専用の期限で行う。
// 初期化タイムアウトはテストから短い値で試せるように引数で受け取る。
export async function createYouTubeAdaptiveClient(
  initTimeoutMs: number = YOUTUBE_CLIENT_INIT_TIMEOUT_MS,
  initRequestTimeoutMs: number = DEFAULT_INIT_REQUEST_TIMEOUT_MS,
): Promise<YouTubeAdaptiveClient> {
  installJavaScriptEvaluator();
  const initSignal = AbortSignal.timeout(initTimeoutMs);
  return await withTimeout(
    runWithYouTubeInitRequestSignal(
      initSignal,
      initRequestTimeoutMs,
      () => Innertube.create({
        lang: "ja",
        location: "JP",
        client_type: ClientType.IOS,
        retrieve_player: false,
        fetch: adaptiveFetch,
      }) as Promise<YouTubeAdaptiveClient>,
    ),
    initSignal,
  );
}

function getOrCreateAdaptiveClientPromise(): Promise<YouTubeAdaptiveClient> {
  if (!adaptiveClientPromise) {
    const created = createYouTubeAdaptiveClient();
    adaptiveClientPromise = created;
    // 生成自体がタイムアウト・失敗した場合は、遅れて reject しても未処理拒否にせずキャッシュを破棄する
    created.catch(() => {
      resetAdaptiveClientIfSame(created);
    });
  }
  return adaptiveClientPromise;
}

// 720p までの H.264 映像と AAC 音声の URL ペアを解決する（ffmpeg で再エンコードなし結合する用）。
export async function resolveYouTubeAdaptiveVideoMedia(
  url: string,
  options: {
    timeoutMs?: number;
    maxBytes?: number;
    clientFactory?: () => Promise<YouTubeAdaptiveClient>;
    signal?: AbortSignal;
  } = {},
): Promise<ResolveYouTubeAdaptiveMediaResult> {
  const videoId = extractYouTubeVideoId(url);
  if (!videoId) {
    return { status: "fallback", reason: "invalid_url" };
  }
  if (options.signal?.aborted) {
    return { status: "fallback", reason: "aborted" };
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeout = createYouTubeTimeout(timeoutMs, options.signal);
  const requestSignal = timeout.signal;

  try {
    let client: YouTubeAdaptiveClient;
    const sharedClientPromise =
      options.clientFactory ? undefined : getOrCreateAdaptiveClientPromise();
    try {
      const clientPromise = options.clientFactory ? options.clientFactory() : sharedClientPromise!;
      client = await withTimeout(clientPromise, requestSignal);
    } catch (err) {
      if (options.signal?.aborted) {
        return { status: "fallback", reason: "aborted" };
      }
      const isTimeout = isTimeoutError(err);
      if (!isTimeout) {
        resetAdaptiveClientIfSame(sharedClientPromise);
      }
      return {
        status: "fallback",
        reason: isTimeout ? "adaptive_timeout" : "adaptive_client_error",
      };
    }

    try {
      if (requestSignal.aborted) {
        return options.signal?.aborted
          ? { status: "fallback", reason: "aborted" }
          : { status: "fallback", reason: "adaptive_timeout" };
      }
      const info = await runWithYouTubeRequestSignal(requestSignal, () =>
        withTimeout(client.getBasicInfo(videoId), requestSignal));
      const adaptiveFormats = info.streaming_data?.adaptive_formats ?? [];

      // 音声は Discord で再生できる AAC (mp4a) のうち、吹替・音声解説（audio_is_default が付いていても）
      // 避けたうえで原音（is_original / audio_is_default）と最高ビットレートを選ぶ（AC-3/E-AC-3 は除外）
      const audioTrackScore = (format: {
        audio_track?: { audio_is_default?: boolean };
        is_original?: boolean;
        is_dubbed?: boolean;
        is_auto_dubbed?: boolean;
        is_descriptive?: boolean;
      }): number => {
        if (
          format.is_dubbed === true ||
          format.is_auto_dubbed === true ||
          format.is_descriptive === true
        ) {
          return 0;
        }
        if (format.is_original === true) {
          return 3;
        }
        if (format.audio_track?.audio_is_default === true) {
          return 2;
        }
        return 1;
      };
      const audio = adaptiveFormats
        .filter((format) => {
          const mime = stringValue(format.mime_type)?.toLowerCase() ?? "";
          const formatUrl = stringValue(format.url);
          const bytes = numberValue(format.content_length);
          return mime.startsWith("audio/mp4")
            && mime.includes("mp4a")
            && format.has_audio === true
            && formatUrl !== null
            && !formatUrl.toLowerCase().includes(".m3u8")
            && isGoogleVideoMediaUrl(formatUrl)
            && bytes !== null
            && bytes > 0;
        })
        .sort((left, right) => {
          const trackDiff = audioTrackScore(right) - audioTrackScore(left);
          if (trackDiff !== 0) {
            return trackDiff;
          }
          return (numberValue(right.bitrate) ?? 0) - (numberValue(left.bitrate) ?? 0);
        })[0];
      if (!audio?.url) {
        return { status: "fallback", reason: "no_adaptive_audio" };
      }
      const audioBytes = numberValue(audio.content_length)!;

      // 映像は上限サイズに収まる最高画質の H.264 (avc1, 短辺 720p以下) を選ぶ（Shorts 縦動画も対象）
      const videoBudget = maxBytes - audioBytes - ADAPTIVE_MUX_OVERHEAD_BYTES;
      if (videoBudget <= 0) {
        return { status: "fallback", reason: "video_too_large" };
      }
      const shortSide = (format: { width?: number; height?: number }): number | null => {
        const height = numberValue(format.height);
        const width = numberValue(format.width);
        if (height === null) {
          return null;
        }
        return width !== null && width > 0 ? Math.min(width, height) : height;
      };
      const video = adaptiveFormats
        .filter((format) => {
          const mime = stringValue(format.mime_type)?.toLowerCase() ?? "";
          const formatUrl = stringValue(format.url);
          const side = shortSide(format);
          const bytes = numberValue(format.content_length);
          return mime.startsWith("video/mp4")
            && mime.includes("avc1")
            && format.has_video === true
            && format.has_audio !== true
            && formatUrl !== null
            && !formatUrl.toLowerCase().includes(".m3u8")
            && isGoogleVideoMediaUrl(formatUrl)
            && side !== null
            && side > 360
            && side <= MAX_ADAPTIVE_SHORT_SIDE
            && bytes !== null
            && bytes > 0
            && bytes <= videoBudget;
        })
        .sort((left, right) => {
          const sideDiff = (shortSide(right) ?? 0) - (shortSide(left) ?? 0);
          if (sideDiff !== 0) {
            return sideDiff;
          }
          return (numberValue(right.bitrate) ?? 0) - (numberValue(left.bitrate) ?? 0);
        })[0];
      if (!video?.url) {
        return { status: "fallback", reason: "no_adaptive_video" };
      }

      return {
        status: "ok",
        videoUrl: video.url,
        videoBytes: numberValue(video.content_length)!,
        audioUrl: audio.url,
        audioBytes,
        shortSide: shortSide(video)!,
      };
    } catch (err) {
      if (options.signal?.aborted) {
        return { status: "fallback", reason: "aborted" };
      }
      const isTimeout = isTimeoutError(err);
      if (!isTimeout) {
        resetAdaptiveClientIfSame(sharedClientPromise);
      }
      return {
        status: "fallback",
        reason: isTimeout ? "adaptive_timeout" : "adaptive_fetch_error",
      };
    }
  } finally {
    timeout.clear();
  }
}
