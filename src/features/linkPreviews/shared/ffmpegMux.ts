import { muxVideoViaWorker } from "../../youtube/mediaWorkerClient.js";

export type MuxVideoOptions = {
  /** 出力の上限。超えたら undefined（添付できないため） */
  maxOutputBytes: number;
  signal?: AbortSignal;
  /** テスト用。省略時は起動時に設定した media-worker の接続先を使う */
  workerBaseUrl?: string;
  /** テスト用。省略時はグローバルの fetch を使う */
  workerFetcher?: typeof fetch;
};

export type MuxVideoFailureReason = "ffmpeg_unavailable" | "ffmpeg_failed" | "too_large" | "aborted";

export type MuxVideoResult =
  | { ok: true; buffer: Buffer }
  | { ok: false; reason: MuxVideoFailureReason };

export type MuxVideo = (video: Buffer, audio: Buffer | undefined, options: MuxVideoOptions) => Promise<MuxVideoResult>;

/**
 * 映像だけのファイルと音声だけのファイル（DASH の各トラック）を、再エンコードせずに1本の mp4 にまとめる。
 * ffmpeg は media-worker 内で動かし、Bot は結果だけを受け取る。
 * ワーカーが使えない・失敗した・上限を超えた場合は理由を返す（呼び出し側はサムネイル表示にフォールバックする）。
 */
export const muxVideoWithFfmpeg: MuxVideo = async (video, audio, options) => {
  if (options.signal?.aborted) {
    return { ok: false, reason: "aborted" };
  }
  return await muxVideoViaWorker(video, audio, {
    maxOutputBytes: options.maxOutputBytes,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.workerBaseUrl !== undefined ? { baseUrl: options.workerBaseUrl } : {}),
    ...(options.workerFetcher !== undefined ? { fetcher: options.workerFetcher } : {}),
  });
};
