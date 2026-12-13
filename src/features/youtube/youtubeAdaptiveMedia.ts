import type { Logger } from "pino";
import { ClientType, Innertube } from "youtubei.js";
import {
  extractYouTubeVideoId,
  isGoogleVideoMediaUrl,
  numberValue,
  withTimeout,
} from "./youtubeVideoMedia.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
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
let adaptiveLogger: Pick<Logger, "warn"> | undefined;

export function setYouTubeAdaptiveLogger(logger: Pick<Logger, "warn">): void {
  adaptiveLogger = logger;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function resetAdaptiveClientIfSame(expected: Promise<YouTubeAdaptiveClient> | undefined): void {
  if (expected && adaptiveClientPromise === expected) {
    adaptiveClientPromise = undefined;
  }
}

// 高画質（720p）の映像・音声分離ストリーム取得用。JSプレイヤー評価が不要な IOS クライアントを使う。
function getOrCreateAdaptiveClientPromise(): Promise<YouTubeAdaptiveClient> {
  if (!adaptiveClientPromise) {
    const created = Innertube.create({
      lang: "ja",
      location: "JP",
      client_type: ClientType.IOS,
      retrieve_player: false,
    }) as Promise<YouTubeAdaptiveClient>;
    adaptiveClientPromise = created;
    // タイムアウト後に遅れて reject した場合も未処理拒否にせずキャッシュを破棄する
    created.catch(() => {
      resetAdaptiveClientIfSame(created);
    });
  }
  return adaptiveClientPromise;
}

async function getAdaptiveClient(): Promise<YouTubeAdaptiveClient> {
  const pending = getOrCreateAdaptiveClientPromise();
  try {
    return await pending;
  } catch (err) {
    resetAdaptiveClientIfSame(pending);
    throw err;
  }
}

export function warmUpYouTubeAdaptiveClient(): void {
  void getAdaptiveClient().catch(() => undefined);
}

// 720p までの H.264 映像と AAC 音声の URL ペアを解決する（ffmpeg で再エンコードなし結合する用）。
export async function resolveYouTubeAdaptiveVideoMedia(
  url: string,
  options: {
    timeoutMs?: number;
    maxBytes?: number;
    clientFactory?: () => Promise<YouTubeAdaptiveClient>;
  } = {},
): Promise<ResolveYouTubeAdaptiveMediaResult> {
  const videoId = extractYouTubeVideoId(url);
  if (!videoId) {
    return { status: "fallback", reason: "invalid_url" };
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const deadline = Date.now() + timeoutMs;

  let client: YouTubeAdaptiveClient;
  const sharedClientPromise = options.clientFactory ? undefined : getOrCreateAdaptiveClientPromise();
  try {
    const clientPromise = options.clientFactory ? options.clientFactory() : sharedClientPromise!;
    client = await withTimeout(clientPromise, Math.max(1, deadline - Date.now()));
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    if (!isTimeout) {
      resetAdaptiveClientIfSame(sharedClientPromise);
    }
    const message = err instanceof Error ? err.message : String(err);
    adaptiveLogger?.warn({ videoId, err: message }, "youtube adaptive client initialization failed");
    return { status: "fallback", reason: isTimeout ? "adaptive_timeout" : "adaptive_client_error" };
  }

  try {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return { status: "fallback", reason: "adaptive_timeout" };
    }
    const info = await withTimeout(client.getBasicInfo(videoId), remainingMs);
    const adaptiveFormats = info.streaming_data?.adaptive_formats ?? [];

    // 音声は Discord で再生できる AAC (mp4a) のうち、吹替・音声解説（audio_is_default が付いていても）を
    // 避けたうえで原音（is_original / audio_is_default）と最高ビットレートを選ぶ（AC-3/E-AC-3 は除外）
    const audioTrackScore = (format: {
      audio_track?: { audio_is_default?: boolean };
      is_original?: boolean;
      is_dubbed?: boolean;
      is_auto_dubbed?: boolean;
      is_descriptive?: boolean;
    }): number => {
      if (format.is_dubbed === true || format.is_auto_dubbed === true || format.is_descriptive === true) {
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
    const isTimeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    if (!isTimeout) {
      resetAdaptiveClientIfSame(sharedClientPromise);
    }
    const message = err instanceof Error ? err.message : String(err);
    adaptiveLogger?.warn({ videoId, err: message }, "youtube adaptive media resolution failed");
    return { status: "fallback", reason: isTimeout ? "adaptive_timeout" : "adaptive_fetch_error" };
  }
}
