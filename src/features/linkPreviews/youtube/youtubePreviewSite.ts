import {
  cacheYouTubeVideoForPost,
  saveYouTubeVideoCacheReferenceForPost,
} from "../../youtube/youtubeVideoCacheService.js";
import { resolveYouTubeVideoMedia } from "../../youtube/youtubeVideoMedia.js";
import { extractYouTubeLinks } from "../shared/linkExtraction.js";
import type { LinkPreviewHandlerDeps, LinkPreviewReplyDeps, LinkPreviewSite } from "../shared/linkPreviewSite.js";
import { attachmentSizeLimitForMessage } from "../shared/messageAttachmentLimit.js";
import {
  buildYouTubeReplyPayloads,
  prepareYouTubeLinkExpansion,
  sendYouTubeLinkExpansion,
  type YouTubePreviewBuildOptions,
} from "./youtubeLinkExpansion.js";
import { waitForNativeYouTubeEmbed } from "./youtubeNativeEmbedWait.js";
import { collectYouTubeReplyTargets } from "./youtubePreviewSource.js";

export type YouTubePreviewSiteDeps = {
  buildYouTubeReplyPayloads?: typeof buildYouTubeReplyPayloads;
  cacheYouTubeVideoForPost?: typeof cacheYouTubeVideoForPost;
  saveYouTubeVideoCacheReference?: typeof saveYouTubeVideoCacheReferenceForPost;
  mediaResolver?: YouTubePreviewBuildOptions["mediaResolver"];
  fetcher?: YouTubePreviewBuildOptions["fetcher"];
};

// リンクプレビュー: YouTube の動画。説明文に含まれる Steam リンクは、後で展開する Steam へ渡す。
export function createYouTubePreviewSite(
  ctx: LinkPreviewHandlerDeps,
  reply: LinkPreviewReplyDeps,
  deps: YouTubePreviewSiteDeps,
): LinkPreviewSite {
  const buildReplyPayloads = deps.buildYouTubeReplyPayloads ?? buildYouTubeReplyPayloads;
  const cacheVideo = deps.cacheYouTubeVideoForPost ?? cacheYouTubeVideoForPost;
  const saveReference = deps.saveYouTubeVideoCacheReference ?? saveYouTubeVideoCacheReferenceForPost;
  const mediaResolver = deps.mediaResolver ?? resolveYouTubeVideoMedia;
  const fetcher = deps.fetcher ?? fetch;
  return {
    hasLinks: (message) => ctx.config.YOUTUBE_PREVIEW_ENABLED && extractYouTubeLinks(message.content).length > 0,
    open(message) {
      const targets = ctx.config.YOUTUBE_PREVIEW_ENABLED
        ? collectYouTubeReplyTargets(extractYouTubeLinks(String(message.content || "")))
        : [];
      let plan: Awaited<ReturnType<typeof prepareYouTubeLinkExpansion>> | null = null;
      return {
        hasTargets: targets.length > 0,
        async prepare() {
          if (targets.length === 0) {
            return;
          }
          plan = await prepareYouTubeLinkExpansion(message, targets, {
            production: ctx.config.BOT_PROFILE === "production",
            cache: async (target) => await cacheVideo(ctx, {
              videoId: target.id!,
              videoUrl: target.canonicalUrl,
            }, { attachmentSizeLimitBytes: attachmentSizeLimitForMessage(message) }),
            waitForNative: async (target) => await waitForNativeYouTubeEmbed(
              message,
              target,
              targets.length === 1,
              ctx.client as unknown as { on?: (...args: unknown[]) => unknown; off?: (...args: unknown[]) => unknown },
            ),
          });
        },
        shouldSuppress: () => targets.length > 0,
        async expand(run) {
          if (!plan) {
            return false;
          }
          const steamLinks = await sendYouTubeLinkExpansion(message, plan, {
            db: ctx.db,
            replyExpansion: reply.replyExpansion,
            mainPgPool: ctx.mainPgPool,
            config: ctx.config,
            log: ctx.log,
            aiRouter: ctx.aiRouter,
            buildReplyPayloads,
            attachmentSizeLimitBytes: attachmentSizeLimitForMessage(message),
            saveReference,
            mediaResolver,
            fetcher,
          });
          run.nestedSteamLinks.push(...steamLinks);
          return true;
        },
      };
    },
  };
}
