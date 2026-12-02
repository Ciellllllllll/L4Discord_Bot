import { extractTikTokLinks } from "../shared/linkExtraction.js";
import type { LinkPreviewHandlerDeps, LinkPreviewReplyDeps, LinkPreviewSite } from "../shared/linkPreviewSite.js";
import { attachmentSizeLimitForMessage } from "../shared/messageAttachmentLimit.js";
import { expandTikTokLinks } from "./tiktokLinkExpansion.js";
import { collectTikTokReplyTargets } from "./tiktokPreviewSource.js";

export type TikTokPreviewSiteDeps = { expandTikTokLinks?: typeof expandTikTokLinks };

// リンクプレビュー: TikTok の投稿。
export function createTikTokPreviewSite(
  ctx: LinkPreviewHandlerDeps,
  reply: LinkPreviewReplyDeps,
  deps: TikTokPreviewSiteDeps,
): LinkPreviewSite {
  const expand = deps.expandTikTokLinks ?? expandTikTokLinks;
  return {
    hasLinks: (message) => extractTikTokLinks(message.content).length > 0,
    open(message) {
      const targets = collectTikTokReplyTargets(extractTikTokLinks(String(message.content || "")));
      return {
        hasTargets: targets.length > 0,
        shouldSuppress: () => targets.length > 0,
        async expand(run) {
          if (targets.length === 0) {
            return false;
          }
          // 共有キューの待ちで後続処理（AutoMod など）を止めないよう、完了を待たずに実行する
          run.backgroundTasks.push(expand(message, targets, {
            db: ctx.db,
            replyExpansion: reply.replyExpansion,
            replyInitial: reply.replyInitial,
            log: ctx.log,
            config: ctx.config,
            aiRouter: ctx.aiRouter,
            attachmentSizeLimitBytes: attachmentSizeLimitForMessage(message),
          }).then(run.recheckLateEmbeds).catch((err: unknown) => {
            ctx.log.warn({ err: String(err), messageId: message.id }, "tiktok preview expansion failed");
          }));
          // まだカードを送っていないので、遅れて付く Embed の確認は展開の完了後に行う。
          return false;
        },
      };
    },
  };
}
