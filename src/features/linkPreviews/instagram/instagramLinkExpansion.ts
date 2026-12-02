import Bottleneck from "bottleneck";
import type { ExpansionReply } from "../shared/linkExpansionTracker.js";
import {
  AttachmentBuilder,
  MessageFlags,
  type Message,
  type MessageCreateOptions,
} from "discord.js";
import type { CoreDeps } from "../../../core/deps.js";
import type { AppConfig } from "../../../core/config.js";
import type { AiProviderRouter } from "../../ai/aiProviderRouter.js";
import type { LocalLlmQueue } from "../../ai/localLlmQueue.js";
import { muxVideoWithFfmpeg, type MuxVideo, type MuxVideoFailureReason } from "../shared/ffmpegMux.js";
import {
  expandQueuedMediaPreviews,
  translateMediaPreview,
  type MediaPreviewPayload,
  type MediaPreviewPreparation,
  type MediaPreviewTranslationOptions,
} from "../shared/mediaPreviewExpansion.js";
import {
  buildOriginalUrlReply,
  isTransientPreviewFailure,
  markRetryablePreview,
  downloadMedia,
  createBoundedPreviewFetch,
  IMAGE_EXTENSIONS,
  IMAGE_MAX_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MEDIA_TOTAL_TIMEOUT_MS,
  type DownloadedMedia,
} from "../shared/previewMediaDownload.js";
import { buildTranslatedPreview } from "../shared/previewPipeline.js";
import { buildPreviewComponents } from "../shared/previewRenderer.js";
import type { ExpansionInitialReply } from "../shared/stagedPreview.js";
import type { savePreviewTranslationState } from "../shared/previewStateRepository.js";
import {
  fetchInstagramPageMedia,
  fetchInstagramPreview,
  type InstagramPreviewResult,
  instagramPreviewToDocument,
  MAX_INSTAGRAM_MEDIA_ITEMS,
  resolveInstagramMirrorMedia,
  type FetchLike,
  type InstagramPageMediaItem,
  type InstagramPost,
  type InstagramReplyTarget,
} from "./instagramPreviewSource.js";

/** 1メッセージで展開する Instagram リンクの上限。動画をメモリに保持するため TikTok と同じく絞る */
export const MAX_INSTAGRAM_TARGETS_PER_MESSAGE = 3;
/** 1投稿分の同時取得は保ちつつ、複数の投稿が重なっても Instagram への同時アクセスを増やさない */
const instagramPreviewLimiter = new Bottleneck({ maxConcurrent: MAX_INSTAGRAM_TARGETS_PER_MESSAGE });
const fetchBounded = createBoundedPreviewFetch(instagramPreviewLimiter);

type LoggerLike = {
  warn: (obj: unknown, msg?: string) => void;
};

export type InstagramPreviewPayload = MediaPreviewPayload;

export type InstagramReplyBuildOptions = MediaPreviewTranslationOptions & {
  /** 先に取得した投稿の情報と翻訳（対象が1件のときだけ渡す）。省略時はここで取得する */
  prepared?: MediaPreviewPreparation<InstagramPreviewResult>;
  fetcher?: FetchLike;
  /** 動画・画像を添付できる合計サイズ（サーバーのブーストレベルに依存）。0 ならミラーにもアクセスしない */
  attachmentSizeLimitBytes: number;
  /** テスト用。メディア取得全体の締め切り（既定 30 秒） */
  mediaTotalTimeoutMs?: number;
  /** テスト用。映像と音声の結合（既定は ffmpeg） */
  muxVideo?: MuxVideo;
};

type AttachedMedia = { mediaUrls?: string[]; files: AttachmentBuilder[] };

function attachmentName(media: DownloadedMedia, index: number): string {
  return media.kind === "video"
    ? `instagram-video-${index}.mp4`
    : `instagram-image-${index}.${IMAGE_EXTENSIONS[media.contentType] ?? "jpg"}`;
}

/**
 * 上限を超える動画を、DASH の低画質の映像トラックと音声トラックを結合して上限内に収める（再エンコードはしない）。
 * 収まる画質が無い・ffmpeg が使えないなどで作れなければ undefined。
 */
async function buildLowQualityVideo(
  dash: NonNullable<InstagramPageMediaItem["dash"]>,
  maxBytes: number,
  deadline: AbortSignal,
  post: InstagramPost,
  options: InstagramReplyBuildOptions,
): Promise<Buffer | undefined> {
  // 各トラックは映像だけ・音声だけでも content-type が video/mp4 のことがあるため、どちらも受け付ける
  const trackLimits = (limit: number) => ({ video: limit, audio: limit });
  let lastFailure: MuxVideoFailureReason | undefined;
  const warn = () => {
    if (lastFailure) options.log?.warn({ reason: lastFailure, shortcode: post.shortcode }, "instagram low-quality video unavailable");
  };
  // 音声は高音質から順に試す。音声のある投稿で音声が1つも取れなければ、無音の動画は送らずサムネイルにする
  const audioTracks = dash.audios.length > 0 ? dash.audios : [undefined];
  for (const audioTrack of audioTracks) {
    // マニフェストのサイズで、この音声と合わせて収まらないと分かっている画質は取得しない
    const audioBytes = audioTrack?.bytes ?? 0;
    const videoTracks = dash.videos.filter((track) => track.bytes === undefined || track.bytes + audioBytes <= maxBytes);
    if (videoTracks.length === 0) continue;
    const audio = audioTrack ? await downloadMedia(audioTrack.url, trackLimits(maxBytes), deadline, options.fetcher) : undefined;
    if (audioTrack && !audio) continue;
    const videoLimit = maxBytes - (audio?.buffer.byteLength ?? 0);
    for (const track of videoTracks) {
      const video = await downloadMedia(track.url, trackLimits(videoLimit), deadline, options.fetcher);
      if (!video) continue;
      const result = await (options.muxVideo ?? muxVideoWithFfmpeg)(video.buffer, audio?.buffer, {
        maxOutputBytes: maxBytes,
        signal: deadline,
      });
      if (result.ok) return result.buffer;
      lastFailure = result.reason;
      // 結合後にコンテナの分だけ上限を超えた・その画質の結合に失敗した場合は、次の低い画質で作り直す。
      // ffmpeg が無い・締め切りを過ぎた場合は、画質や音声を変えても作れないので打ち切る
      if (result.reason !== "too_large" && result.reason !== "ffmpeg_failed") {
        warn();
        return undefined;
      }
    }
  }
  warn();
  return undefined;
}

/**
 * 投稿の各項目（動画・画像）を CDN から取得して添付する。項目の URL は本体ページの投稿データから得て、
 * 得られなければミラー経由で得る。合計が上限を超えないよう残り容量を減らしながら取得し、
 * 取得できなかった項目は表示しない。ただし1番目の項目（リールの動画やカルーセルの先頭）が取れなかったときは、
 * そのカバー画像である本体の OG 画像を先頭に表示する。
 * 上限を超える動画は、本体ページに画質違いのトラックがあれば低画質版を作って添付する。
 */
async function attachInstagramMedia(post: InstagramPost, options: InstagramReplyBuildOptions): Promise<AttachedMedia> {
  if (options.attachmentSizeLimitBytes <= 0) return { files: [] };
  const deadline = AbortSignal.timeout(options.mediaTotalTimeoutMs ?? MEDIA_TOTAL_TIMEOUT_MS);
  let remaining = options.attachmentSizeLimitBytes;
  const items: Array<{ url: string; file: AttachmentBuilder }> = [];
  const download = async (url: string, limits: Parameters<typeof downloadMedia>[1], index: number) => {
    const media = await downloadMedia(url, limits, deadline, options.fetcher);
    if (!media) return undefined;
    remaining -= media.buffer.byteLength;
    const name = attachmentName(media, index);
    return { url: `attachment://${name}`, file: new AttachmentBuilder(media.buffer, { name }) };
  };

  const pageMedia = await fetchInstagramPageMedia(post, deadline, options.fetcher);
  const itemCount = pageMedia?.length ?? MAX_INSTAGRAM_MEDIA_ITEMS;
  let firstItemAttached = false;
  for (let index = 1; index <= itemCount; index += 1) {
    // 先頭を OG 画像で補う枠を1件残す
    if (remaining <= 0 || items.length >= MAX_ATTACHMENTS_PER_MESSAGE - (firstItemAttached ? 0 : 1) || deadline.aborted) break;
    const limits = { video: remaining, image: Math.min(IMAGE_MAX_BYTES, remaining) };
    const pageItem = pageMedia?.[index - 1];
    const candidates = pageItem?.urls ?? [];
    let item: Awaited<ReturnType<typeof download>>;
    // 本体ページの候補（画質・サイズ違い）を順に試す
    for (const url of candidates) {
      item = await download(url, limits, index);
      if (item) break;
    }
    // 上限を超える動画は、低画質の映像と音声を結合して上限内に収める
    if (!item && pageItem?.dash) {
      const lowQuality = await buildLowQualityVideo(pageItem.dash, remaining, deadline, post, options);
      if (lowQuality) {
        remaining -= lowQuality.byteLength;
        const name = `instagram-video-${index}.mp4`;
        item = { url: `attachment://${name}`, file: new AttachmentBuilder(lowQuality, { name }) };
      }
    }
    if (!item) {
      // 本体ページで取れなかった項目だけ、同じ番号をミラーで補う
      const mirrorUrl = await resolveInstagramMirrorMedia(post.shortcode, index, deadline, options.fetcher);
      // ミラーだけが頼りのときは、項目が尽きたかミラーが使えないので打ち切る
      if (!mirrorUrl && !pageMedia) break;
      if (mirrorUrl && !candidates.includes(mirrorUrl)) item = await download(mirrorUrl, limits, index);
    }
    if (!item) continue;
    items.push(item);
    if (index === 1) firstItemAttached = true;
  }
  const mediaUrls = items.map((item) => item.url);
  const files = items.map((item) => item.file);
  if (firstItemAttached || !post.imageUrl) return { ...(items.length > 0 ? { mediaUrls } : {}), files };

  const cover = await download(post.imageUrl, { image: Math.min(IMAGE_MAX_BYTES, remaining) }, 1);
  // 取得できなければ OG 画像のURLのまま表示する（CDN のURLは失効するが、何も出ないよりよい）
  return {
    mediaUrls: [cover?.url ?? post.imageUrl, ...mediaUrls],
    files: cover ? [cover.file, ...files] : files,
  };
}

async function buildInstagramReplyPayload(
  target: InstagramReplyTarget,
  options: InstagramReplyBuildOptions,
): Promise<InstagramPreviewPayload | MessageCreateOptions> {
  const result = options.prepared?.result ?? await fetchInstagramPreview(target, options.fetcher);
  if (result.status !== "ok") {
    options.log?.warn({ reason: result.reason, url: target.url }, "instagram preview fallback");
    const fallback = buildOriginalUrlReply(target.url);
    return isTransientPreviewFailure(result.reason) ? markRetryablePreview(fallback) : fallback;
  }
  // 翻訳とメディアの取得は互いに依存しないので、同時に進める。
  // 保存スキーマは https URL のみ許可するため、状態には attachment:// を含まないこの文書を保存する
  // （表示切り替えは本文テキストのみ差し替えるので、メディア部分の違いは影響しない）。
  const sourceDocument = instagramPreviewToDocument(result.post);
  const [translations, media] = await Promise.all([
    options.prepared?.translations ?? translateMediaPreview(sourceDocument, options, "instagram"),
    attachInstagramMedia(result.post, options),
  ]);
  const built = await buildTranslatedPreview(
    instagramPreviewToDocument(result.post, media.mediaUrls ? { mediaUrls: media.mediaUrls } : {}),
    { translate: async () => translations },
  );
  return {
    embeds: [],
    flags: MessageFlags.IsComponentsV2,
    components: built.components,
    files: media.files,
    allowedMentions: { parse: [], repliedUser: false },
    ...(built.state ? { previewState: { ...built.state, document: sourceDocument } } : {}),
  } satisfies InstagramPreviewPayload;
}

/** 動画を待たずに出すカード（画像は元の URL のまま）と、投稿の情報・翻訳を用意する。 */
async function prepareInstagramPreview(target: InstagramReplyTarget, options: InstagramReplyBuildOptions) {
  const result = await fetchBounded(() => fetchInstagramPreview(target, options.fetcher));
  if (!result) return undefined;
  if (result.status !== "ok") return { prepared: { result } };
  const document = instagramPreviewToDocument(result.post);
  return {
    prepared: { result, translations: translateMediaPreview(document, options, "instagram") },
    initial: {
      embeds: [],
      flags: MessageFlags.IsComponentsV2 as const,
      components: buildPreviewComponents(document, { translations: {} }),
      allowedMentions: { parse: [] as [], repliedUser: false as const },
    },
  };
}

/** 渡された対象を1件ずつ順番に構築する（ダウンロードを同時に走らせない）。 */
export async function buildInstagramReplyPayloads(
  targets: readonly InstagramReplyTarget[],
  options: InstagramReplyBuildOptions,
): Promise<Array<InstagramPreviewPayload | MessageCreateOptions>> {
  const payloads: Array<InstagramPreviewPayload | MessageCreateOptions> = [];
  for (const target of targets) {
    payloads.push(await buildInstagramReplyPayload(target, options));
  }
  return payloads;
}

type InstagramExpansionDeps = {
  replyExpansion?: ExpansionReply;
  replyInitial?: ExpansionInitialReply;
  db: CoreDeps["db"];
  log: LoggerLike;
  attachmentSizeLimitBytes: number;
  config?: AppConfig;
  aiRouter?: AiProviderRouter;
  buildReplyPayloads?: typeof buildInstagramReplyPayloads;
  saveState?: typeof savePreviewTranslationState;
  /** テスト用。省略時はプロセス全体で共有するキュー（TikTok と共用）を使う */
  queue?: LocalLlmQueue;
};

export async function expandInstagramLinks(
  message: Message,
  targets: readonly InstagramReplyTarget[],
  deps: InstagramExpansionDeps,
): Promise<void> {
  const build = deps.buildReplyPayloads ?? buildInstagramReplyPayloads;
  const options: InstagramReplyBuildOptions = {
    attachmentSizeLimitBytes: deps.attachmentSizeLimitBytes,
    ...(deps.config ? { config: deps.config } : {}),
    log: deps.log,
    aiRouter: deps.aiRouter,
    guildId: message.guildId ?? deps.config?.GUILD_ID,
  };
  await expandQueuedMediaPreviews<InstagramReplyTarget, InstagramPreviewResult>(message, targets, {
    source: "instagram",
    maxTargets: MAX_INSTAGRAM_TARGETS_PER_MESSAGE,
    build: async (target, prepared) => (await build([target], prepared ? { ...options, prepared } : options))[0],
    ...(deps.replyInitial ? { prepare: (target: InstagramReplyTarget) => prepareInstagramPreview(target, options), replyInitial: deps.replyInitial } : {}),
    db: deps.db,
    replyExpansion: deps.replyExpansion,
    log: deps.log,
    ...(deps.saveState ? { saveState: deps.saveState } : {}),
    ...(deps.queue ? { queue: deps.queue } : {}),
  });
}
