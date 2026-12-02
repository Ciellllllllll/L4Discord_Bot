import { extractInstagramLinks } from "../shared/linkExtraction.js";
import type { LinkPreviewHandlerDeps, LinkPreviewReplyDeps, LinkPreviewSite } from "../shared/linkPreviewSite.js";
import { attachmentSizeLimitForMessage } from "../shared/messageAttachmentLimit.js";
import { expandInstagramLinks } from "./instagramLinkExpansion.js";
import { collectInstagramReplyTargets } from "./instagramPreviewSource.js";

export type InstagramPreviewSiteDeps = { expandInstagramLinks?: typeof expandInstagramLinks };

// リンクプレビュー: Instagram の投稿。
export function createInstagramPreviewSite(
  ctx: LinkPreviewHandlerDeps,
  reply: LinkPreviewReplyDeps,
  deps: InstagramPreviewSiteDeps,
): LinkPreviewSite {
  const expand = deps.expandInstagramLinks ?? expandInstagramLinks;
  return {
    hasLinks: (message) => extractInstagramLinks(message.content).length > 0,
    open(message) {
      const targets = collectInstagramReplyTargets(extractInstagramLinks(String(message.content || "")));
      return {
        hasTargets: targets.length > 0,
        shouldSuppress: () => targets.length > 0,
        async expand(run) {
          if (targets.length === 0) {
            return false;
          }
          // TikTok と同じ共有キューを使うため、待ちで後続処理を止めないよう完了を待たずに実行する
          run.backgroundTasks.push(expand(message, targets, {
            db: ctx.db,
            replyExpansion: reply.replyExpansion,
            replyInitial: reply.replyInitial,
            log: ctx.log,
            config: ctx.config,
            aiRouter: ctx.aiRouter,
            attachmentSizeLimitBytes: attachmentSizeLimitForMessage(message),
          }).then(run.recheckLateEmbeds).catch((err: unknown) => {
            ctx.log.warn({ err: String(err), messageId: message.id }, "instagram preview expansion failed");
          }));
          // まだカードを送っていないので、遅れて付く Embed の確認は展開の完了後に行う。
          return false;
        },
      };
    },
  };
}
