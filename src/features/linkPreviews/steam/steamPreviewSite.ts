import { extractSteamLinksFromMessage } from "../shared/linkExtraction.js";
import type { LinkPreviewHandlerDeps, LinkPreviewReplyDeps, LinkPreviewSite } from "../shared/linkPreviewSite.js";
import { runStaged } from "../shared/stagedPreview.js";
import { buildSteamReplyPayloads, sendSteamLinkExpansion } from "./steamLinkExpansion.js";
import { collectSteamReplyTargets } from "./steamPreviewSource.js";

export type SteamPreviewSiteDeps = { buildSteamReplyPayloads?: typeof buildSteamReplyPayloads };

// リンクプレビュー: Steam。投稿のリンクと、X・YouTube の展開結果に含まれるリンクをまとめて展開する。
export function createSteamPreviewSite(
  ctx: LinkPreviewHandlerDeps,
  reply: LinkPreviewReplyDeps,
  deps: SteamPreviewSiteDeps,
): LinkPreviewSite {
  const buildReplyPayloads = deps.buildSteamReplyPayloads ?? buildSteamReplyPayloads;
  return {
    hasLinks: (message) => extractSteamLinksFromMessage(message).length > 0,
    open(message) {
      const directLinks = extractSteamLinksFromMessage(message);
      return {
        hasTargets: directLinks.length > 0,
        shouldSuppress: () => directLinks.length > 0,
        async expand(run) {
          const targets = collectSteamReplyTargets([...directLinks, ...run.nestedSteamLinks]);
          if (targets.length === 0) {
            return false;
          }
          await runStaged(run, (initialSent) => sendSteamLinkExpansion(message, targets, {
            db: ctx.db,
            replyInitial: reply.replyInitial,
            onInitialSent: initialSent,
            replyExpansion: reply.replyExpansion,
            mainPgPool: ctx.mainPgPool,
            config: ctx.config,
            log: ctx.log,
            aiRouter: ctx.aiRouter,
            buildReplyPayloads,
          }));
          return true;
        },
      };
    },
  };
}
