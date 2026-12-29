import { execFile, spawn } from "node:child_process";
import { rename, rm, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { googleVideoContentLength } from "./googleVideoDownload.js";
import { downloadGoogleVideoToFile } from "./googleVideoFileDownload.js";
import type { resolveYouTubeAdaptiveVideoMedia } from "./youtubeAdaptiveMedia.js";
import { isGoogleVideoMediaUrl } from "./youtubeMedia.js";

const execFileAsync = promisify(execFile);
const FFMPEG_CHECK_TIMEOUT_MS = 5_000;
const FFMPEG_KILL_GRACE_MS = 500;

// 呼び出し元の中断シグナルと、処理固有のタイムアウトを合成する。
function combineWithTimeout(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
}

let ffmpegAvailablePromise: Promise<boolean> | undefined;

// ffmpeg の有無を確認して記憶する。ENOENT 以外の一時エラー時は次回再確認できるよう記憶を破棄する。
export function isFfmpegAvailable(): Promise<boolean> {
  ffmpegAvailablePromise ??= execFileAsync("ffmpeg", ["-version"], {
    timeout: FFMPEG_CHECK_TIMEOUT_MS,
    windowsHide: true,
  })
    .then(() => true)
    .catch((error: NodeJS.ErrnoException) => {
      if (error?.code !== "ENOENT") {
        ffmpegAvailablePromise = undefined;
      }
      return false;
    });
  return ffmpegAvailablePromise;
}

function runFfmpegMux(
  videoPath: string,
  audioPath: string,
  outputPath: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("ffmpeg aborted"));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      "ffmpeg",
      [
        "-nostdin",
        "-y",
        "-loglevel",
        "error",
        "-i",
        videoPath,
        "-i",
        audioPath,
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
        outputPath,
      ],
      { stdio: "ignore", windowsHide: true },
    );
    let aborted = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      aborted = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, FFMPEG_KILL_GRACE_MS);
      killTimer.unref();
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    child.once("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    });

    // 中断時も子プロセスが完全終了しファイルを閉じるまで待ってから返す（後続フォールバックとの競合防止）
    child.once("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (!aborted && code === 0) {
        resolve();
      } else {
        reject(new Error(aborted ? "ffmpeg aborted" : `ffmpeg exited with code ${code ?? "signal"}`));
      }
    });
  });
}

export type AdaptiveMuxInput = {
  videoUrl: string;
  videoBytes: number;
  audioUrl: string;
  audioBytes: number;
  outputPath: string;
  maxBytes: number;
  signal?: AbortSignal;
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>;
  checkFfmpeg?: () => Promise<boolean>;
};

export type AdaptiveMuxResult =
  | { status: "ok"; sizeBytes: number }
  | { status: "error"; reason: string };

// 映像と音声を並列ダウンロードし、再エンコードなし（-c copy）かつ faststart 付きで MP4 に結合する。
// 一時ファイルは .part で終わる名前にし、強制終了時もキャッシュ誤認されず自動掃除されるようにする。
export async function downloadAndMuxAdaptiveYouTubeVideo(
  input: AdaptiveMuxInput,
): Promise<AdaptiveMuxResult> {
  if (
    input.videoBytes <= 0
    || input.audioBytes <= 0
    || input.videoBytes + input.audioBytes > input.maxBytes
  ) {
    return { status: "error", reason: "video_too_large" };
  }

  const hasFfmpeg = await (input.checkFfmpeg ?? isFfmpegAvailable)();
  if (!hasFfmpeg) {
    return { status: "error", reason: "ffmpeg_unavailable" };
  }

  const videoTempPath = `${input.outputPath}.v.part`;
  const audioTempPath = `${input.outputPath}.a.part`;
  const muxTempPath = `${input.outputPath}.mux.part`;
  const abort = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, abort.signal]) : abort.signal;
  let succeeded = false;

  try {
    // 映像と音声を同時に並列ダウンロードする。片方が失敗したらもう片方も即座に止める
    const [videoResult, audioResult] = await Promise.all([
      downloadGoogleVideoToFile(input.videoUrl, videoTempPath, {
        fetcher: input.fetcher,
        signal,
        maxBytes: input.videoBytes,
        knownTotalBytes: input.videoBytes,
        allowSingleFallback: false,
      }).then((result) => {
        if (result.status !== "ok") {
          abort.abort();
        }
        return result;
      }),
      downloadGoogleVideoToFile(input.audioUrl, audioTempPath, {
        fetcher: input.fetcher,
        signal,
        maxBytes: input.audioBytes,
        knownTotalBytes: input.audioBytes,
        allowSingleFallback: false,
      }).then((result) => {
        if (result.status !== "ok") {
          abort.abort();
        }
        return result;
      }),
    ]);

    if (videoResult.status !== "ok") {
      return { status: "error", reason: videoResult.reason };
    }
    if (audioResult.status !== "ok") {
      return { status: "error", reason: audioResult.reason };
    }

    // 別の一時ファイルへ結合し、サイズ検証が通ったときだけ outputPath へ原子的に差し替える
    await runFfmpegMux(videoTempPath, audioTempPath, muxTempPath, input.signal);

    const outputStat = await stat(muxTempPath);
    if (outputStat.size <= 0 || outputStat.size > input.maxBytes) {
      return { status: "error", reason: "mux_size_invalid" };
    }
    await rename(muxTempPath, input.outputPath);
    succeeded = true;
    return { status: "ok", sizeBytes: outputStat.size };
  } catch {
    return { status: "error", reason: "adaptive_mux_error" };
  } finally {
    const removals = [
      rm(videoTempPath, { force: true }).catch(() => undefined),
      rm(audioTempPath, { force: true }).catch(() => undefined),
    ];
    if (!succeeded) {
      removals.push(rm(muxTempPath, { force: true }).catch(() => undefined));
    }
    await Promise.all(removals);
  }
}

// ffmpeg の有無を確認したうえで 720p の URL 解決を短い時間制限で試す。
export async function resolveAdaptiveWithFfmpegCheck(input: {
  videoUrl: string;
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
  adaptiveResolver?: typeof resolveYouTubeAdaptiveVideoMedia;
  checkFfmpeg: () => Promise<boolean>;
}): Promise<Awaited<ReturnType<typeof resolveYouTubeAdaptiveVideoMedia>>> {
  if (!input.adaptiveResolver) {
    return { status: "fallback", reason: "adaptive_disabled" };
  }
  try {
    const hasFfmpeg = await input.checkFfmpeg();
    if (!hasFfmpeg) {
      return { status: "fallback", reason: "ffmpeg_unavailable" };
    }
    const resolveTimeoutMs = Math.max(1, Math.floor(input.timeoutMs * 0.3));
    return await input.adaptiveResolver(input.videoUrl, {
      timeoutMs: resolveTimeoutMs,
      maxBytes: input.maxBytes,
      signal: input.signal,
    });
  } catch {
    return { status: "fallback", reason: "adaptive_error" };
  }
}

export type PersistVideoDownloadInput = {
  partPath: string;
  timeoutMs: number;
  maxPersistBytes: number;
  maxAdaptiveBytes: number;
  adaptive:
    | { status: "ok"; videoUrl: string; videoBytes: number; audioUrl: string; audioBytes: number }
    | { status: "fallback"; reason: string };
  resolveFallbackMedia: () => Promise<{ status: "ok"; mediaUrl: string } | { status: "fallback"; reason: string }>;
  fetcher: typeof fetch;
  checkFfmpeg: () => Promise<boolean>;
  adaptiveMuxer?: typeof downloadAndMuxAdaptiveYouTubeVideo;
  onAdaptiveFallback?: (reason: string) => void;
  checkCapacity: (incomingBytes: number, requiredDiskBytes: number) => string | null;
  isMp4ContentType: (contentType: string | null) => boolean;
  signal?: AbortSignal;
};

export type PersistVideoDownloadResult =
  | { status: "ok"; sizeBytes: number }
  | { status: "error"; reason: string; googleFallbackUrl?: string };

// 720p 結合を試み、失敗時は 360p 一体型保存へフォールバックする。
// 360p 側は URL 解決完了後から独自の timeoutMs を使い、720p や再試行の遅延で圧迫されないようにする。
export async function downloadYouTubeVideoPart(
  input: PersistVideoDownloadInput,
): Promise<PersistVideoDownloadResult> {
  const adaptiveMuxer = input.adaptiveMuxer ?? downloadAndMuxAdaptiveYouTubeVideo;

  if (input.adaptive.status === "ok") {
    const estimatedBytes = input.adaptive.videoBytes + input.adaptive.audioBytes;
    // 一時ファイル（映像＋音声）と結合後ファイルが同時に存在するため、空き容量は2倍で見積もる
    const precheckReason = input.checkCapacity(estimatedBytes, estimatedBytes * 2);
    if (precheckReason) {
      input.onAdaptiveFallback?.(precheckReason);
    } else {
      const adaptiveBudgetMs = Math.max(1, Math.floor(input.timeoutMs * 0.4));
      const muxed = await adaptiveMuxer({
        videoUrl: input.adaptive.videoUrl,
        videoBytes: input.adaptive.videoBytes,
        audioUrl: input.adaptive.audioUrl,
        audioBytes: input.adaptive.audioBytes,
        outputPath: input.partPath,
        maxBytes: input.maxAdaptiveBytes,
        signal: combineWithTimeout(adaptiveBudgetMs, input.signal),
        fetcher: input.fetcher,
        checkFfmpeg: input.checkFfmpeg,
      });
      if (muxed.status === "ok") {
        return { status: "ok", sizeBytes: muxed.sizeBytes };
      }
      input.onAdaptiveFallback?.(muxed.reason);
      await rm(input.partPath, { force: true }).catch(() => undefined);
    }
  } else {
    input.onAdaptiveFallback?.(input.adaptive.reason);
  }

  // 720p が使えない・失敗したときだけ 360p 解決結果を待つ（遅い再試行で 720p を待たせない）
  const fallbackMedia = await input.resolveFallbackMedia();
  if (fallbackMedia.status !== "ok") {
    return {
      status: "error",
      reason: `media_resolver_${fallbackMedia.reason}`,
    };
  }
  if (!isGoogleVideoMediaUrl(fallbackMedia.mediaUrl)) {
    return { status: "error", reason: "invalid_google_url" };
  }
  const googleFallbackUrl = fallbackMedia.mediaUrl;
  const declaredBytes = googleVideoContentLength(googleFallbackUrl);
  if (declaredBytes !== null) {
    if (declaredBytes > input.maxPersistBytes) {
      return { status: "error", reason: "video_too_large", googleFallbackUrl };
    }
    const capacityReason = input.checkCapacity(declaredBytes, declaredBytes);
    if (capacityReason) {
      return { status: "error", reason: capacityReason, googleFallbackUrl };
    }
  }

  const downloaded = await downloadGoogleVideoToFile(googleFallbackUrl, input.partPath, {
    fetcher: input.fetcher,
    headers: { Accept: "video/mp4,video/*;q=0.9,*/*;q=0.1" },
    signal: combineWithTimeout(input.timeoutMs, input.signal),
    maxBytes: input.maxPersistBytes,
    beforeWrite: ({ totalBytes, contentType }) => {
      if (!input.isMp4ContentType(contentType)) {
        return "invalid_source_content_type";
      }
      return totalBytes !== null ? input.checkCapacity(totalBytes, totalBytes) : null;
    },
  });
  if (downloaded.status !== "ok") {
    return { status: "error", reason: downloaded.reason, googleFallbackUrl };
  }
  return { status: "ok", sizeBytes: downloaded.contentLength };
}
