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
  chunkUrlsForMessages,
  createBoundedPreviewFetch,
  downloadMedia,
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
  fetchTikTokPreview,
  type TikTokPreviewResult,
  tiktokPreviewToDocument,
  tiktokStillMediaUrls,
  type FetchLike,
  type TikTokPreview,
  type TikTokReplyTarget,
} from "./tiktokPreviewSource.js";

export { chunkUrlsForMessages };

/** 1メッセージで展開する TikTok リンクの上限。動画は最大100MBをメモリに保持するため絞る */
export const MAX_TIKTOK_TARGETS_PER_MESSAGE = 3;
/** 取得を共有キューの外へ出したため、tikwm の無料枠（毎秒1回）を超えないようここで間隔を空ける */
const tikwmLimiter = new Bottleneck({ maxConcurrent: 1, minTime: 1_100 });
const fetchBounded = createBoundedPreviewFetch(tikwmLimiter);
/** メディアの URL の失効を示す応答。容量超過や通信の遅れでは取り直さない */
const EXPIRED_MEDIA_STATUSES: ReadonlySet<number> = new Set([401, 403, 404, 410]);
export const TIKTOK_MEDIA_ATTACHMENT_FILENAME = "tiktok-preview.mp4";

type LoggerLike = {
  warn: (obj: unknown, msg?: string) => void;
};

export type TikTokPreviewPayload = MediaPreviewPayload;

export type TikTokReplyBuildOptions = MediaPreviewTranslationOptions & {
  /** 先に取得した投稿の情報と翻訳（対象が1件のときだけ渡す）。省略時はここで取得する */
  prepared?: MediaPreviewPreparation<TikTokPreviewResult>;
  fetcher?: FetchLike;
  /** 動画を添付できる最大サイズ（サーバーのブーストレベルに依存）。0 なら動画をダウンロードしない */
  attachmentSizeLimitBytes: number;
  /** テスト用。メディア取得全体の締め切り（既定 30 秒） */
  mediaTotalTimeoutMs?: number;
};

export function buildTikTokFallbackReply(urls: string | readonly string[]): MessageCreateOptions {
  return buildOriginalUrlReply(urls);
}

type AttachedMedia = { mediaUrls: string[]; avatarUrl?: string; files: AttachmentBuilder[] };

/**
 * 動画・画像・アイコンを添付ファイルにする。合計が上限を超えないよう残り容量を減らしながら取得し、
 * 取得できなかった画像や締め切り後の分は元URLのまま表示する。
 * 先に取得した URL がキュー待ちの間に失効していたら、一度だけ取り直し、失効した分から続ける。
 */
async function attachTikTokMedia(
  target: TikTokReplyTarget,
  video: TikTokPreview,
  options: TikTokReplyBuildOptions,
): Promise<AttachedMedia> {
  const deadline = AbortSignal.timeout(options.mediaTotalTimeoutMs ?? MEDIA_TOTAL_TIMEOUT_MS);
  const baseFetcher = options.fetcher ?? fetch;
  let remaining = options.attachmentSizeLimitBytes;
  let current = video;
  let refreshed = !options.prepared;
  const files: AttachmentBuilder[] = [];
  const download = async (
    pick: (source: TikTokPreview) => string | undefined,
    limits: () => Parameters<typeof downloadMedia>[1],
  ): Promise<{ media?: DownloadedMedia; url?: string }> => {
    const url = pick(current) ?? pick(video);
    if (!url) return {};
    let expired = false;
    const media = await downloadMedia(url, limits(), deadline, async (requestUrl, init) => {
      const response = await baseFetcher(requestUrl, init);
      expired = EXPIRED_MEDIA_STATUSES.has(response.status);
      return response;
    });
    if (media || !expired || refreshed || deadline.aborted) return { media, url };
    refreshed = true;
    // 待っている他の投稿の先読みより優先する
    const fresh = await tikwmLimiter.schedule({ priority: 0 }, () => fetchTikTokPreview(target, options.fetcher));
    if (fresh.status === "ok") current = fresh.video;
    const freshUrl = pick(current) ?? url;
    if (freshUrl === url) return { url };
    return { media: await downloadMedia(freshUrl, limits(), deadline, options.fetcher), url: freshUrl };
  };
  const attach = (media: DownloadedMedia, name: string): string => {
    remaining -= media.buffer.byteLength;
    files.push(new AttachmentBuilder(media.buffer, { name }));
    return `attachment://${name}`;
  };
  const attachImage = async (
    pick: (source: TikTokPreview) => string | undefined,
    baseName: string,
  ): Promise<string | undefined> => {
    // 写真10枚＋アイコンなど、添付数の上限を超える分は元URLのまま表示する
    if (files.length >= MAX_ATTACHMENTS_PER_MESSAGE) return pick(current) ?? pick(video);
    const { media, url } = await download(pick, () => ({ image: Math.min(IMAGE_MAX_BYTES, remaining) }));
    return media ? attach(media, `${baseName}.${IMAGE_EXTENSIONS[media.contentType] ?? "jpg"}`) : url;
  };

  const mediaUrls: string[] = [];
  const { media: videoMedia } = await download((source) => source.playUrl, () => ({ video: remaining }));
  if (videoMedia) {
    mediaUrls.push(attach(videoMedia, TIKTOK_MEDIA_ATTACHMENT_FILENAME));
  } else {
    for (const index of tiktokStillMediaUrls(video).keys()) {
      const url = await attachImage((source) => tiktokStillMediaUrls(source)[index], `tiktok-image-${index + 1}`);
      if (url) mediaUrls.push(url);
    }
  }
  const avatarUrl = await attachImage((source) => source.author.avatarUrl, "tiktok-avatar");
  return { mediaUrls, ...(avatarUrl ? { avatarUrl } : {}), files };
}

async function buildTikTokReplyPayload(
  target: TikTokReplyTarget,
  options: TikTokReplyBuildOptions,
): Promise<TikTokPreviewPayload | MessageCreateOptions> {
  const result = options.prepared?.result ?? await fetchTikTokPreview(target, options.fetcher);
  if (result.status !== "ok") {
    const fallback = buildTikTokFallbackReply(target.url);
    return isTransientPreviewFailure(result.reason) ? markRetryablePreview(fallback) : fallback;
  }
  // 翻訳とメディアの取得は互いに依存しないので、同時に進める。
  // 保存スキーマは https URL のみ許可するため、状態には attachment:// を含まないこの文書を保存する
  // （表示切り替えは本文テキストのみ差し替えるので、メディア部分の違いは影響しない）。
  const sourceDocument = tiktokPreviewToDocument(result.video);
  const [translations, media] = await Promise.all([
    options.prepared?.translations ?? translateMediaPreview(sourceDocument, options, "tiktok"),
    attachTikTokMedia(target, result.video, options),
  ]);
  const built = await buildTranslatedPreview(tiktokPreviewToDocument(result.video, media), {
    translate: async () => translations,
  });
  return {
    embeds: [],
    flags: MessageFlags.IsComponentsV2,
    components: built.components,
    files: media.files,
    allowedMentions: { parse: [], repliedUser: false },
    ...(built.state ? { previewState: { ...built.state, document: sourceDocument } } : {}),
  } satisfies TikTokPreviewPayload;
}

/** 動画を待たずに出すカード（画像は元の URL のまま）と、投稿の情報・翻訳を用意する。 */
async function prepareTikTokPreview(target: TikTokReplyTarget, options: TikTokReplyBuildOptions) {
  const result = await fetchBounded(() => fetchTikTokPreview(target, options.fetcher));
  if (!result) return undefined;
  if (result.status !== "ok") return { prepared: { result } };
  const document = tiktokPreviewToDocument(result.video);
  return {
    prepared: { result, translations: translateMediaPreview(document, options, "tiktok") },
    initial: {
      embeds: [],
      flags: MessageFlags.IsComponentsV2 as const,
      components: buildPreviewComponents(document, { translations: {} }),
      allowedMentions: { parse: [] as [], repliedUser: false as const },
    },
  };
}

/** 渡された対象を1件ずつ順番に構築する（ダウンロードを同時に走らせない）。 */
export async function buildTikTokReplyPayloads(
  targets: readonly TikTokReplyTarget[],
  options: TikTokReplyBuildOptions,
): Promise<Array<TikTokPreviewPayload | MessageCreateOptions>> {
  const payloads: Array<TikTokPreviewPayload | MessageCreateOptions> = [];
  for (const target of targets) {
    payloads.push(await buildTikTokReplyPayload(target, options));
  }
  return payloads;
}

type TikTokExpansionDeps = {
  replyExpansion?: ExpansionReply;
  replyInitial?: ExpansionInitialReply;
  db: CoreDeps["db"];
  log: LoggerLike;
  attachmentSizeLimitBytes: number;
  config?: AppConfig;
  aiRouter?: AiProviderRouter;
  buildReplyPayloads?: typeof buildTikTokReplyPayloads;
  saveState?: typeof savePreviewTranslationState;
  /** テスト用。省略時はプロセス全体で共有するキューを使う */
  queue?: LocalLlmQueue;
};

export async function expandTikTokLinks(
  message: Message,
  targets: readonly TikTokReplyTarget[],
  deps: TikTokExpansionDeps,
): Promise<void> {
  const build = deps.buildReplyPayloads ?? buildTikTokReplyPayloads;
  const options: TikTokReplyBuildOptions = {
    attachmentSizeLimitBytes: deps.attachmentSizeLimitBytes,
    ...(deps.config ? { config: deps.config } : {}),
    log: deps.log,
    aiRouter: deps.aiRouter,
    guildId: message.guildId ?? deps.config?.GUILD_ID,
  };
  await expandQueuedMediaPreviews<TikTokReplyTarget, TikTokPreviewResult>(message, targets, {
    source: "tiktok",
    maxTargets: MAX_TIKTOK_TARGETS_PER_MESSAGE,
    build: async (target, prepared) => (await build([target], prepared ? { ...options, prepared } : options))[0],
    ...(deps.replyInitial ? { prepare: (target: TikTokReplyTarget) => prepareTikTokPreview(target, options), replyInitial: deps.replyInitial } : {}),
    db: deps.db,
    replyExpansion: deps.replyExpansion,
    log: deps.log,
    ...(deps.saveState ? { saveState: deps.saveState } : {}),
    ...(deps.queue ? { queue: deps.queue } : {}),
  });
}
