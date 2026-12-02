import { extractXLinks } from "../shared/linkExtraction.js";
import type { LinkPreviewHandlerDeps, LinkPreviewReplyDeps, LinkPreviewSite } from "../shared/linkPreviewSite.js";
import { runStaged } from "../shared/stagedPreview.js";
import { buildTwitterReplyPayloads, expandTwitterLinks } from "./twitterLinkExpansion.js";
import { collectTwitterReplyTargets } from "./twitterPreviewSource.js";

export type TwitterPreviewSiteDeps = {
  buildVxTwitterReplyPayloads?: typeof buildTwitterReplyPayloads;
  expandTwitterLinks?: typeof expandTwitterLinks;
};

// リンクプレビュー: X の投稿。引用などに含まれる Steam リンクは、後で展開する Steam へ渡す。
export function createTwitterPreviewSite(
  ctx: LinkPreviewHandlerDeps,
  reply: LinkPreviewReplyDeps,
  deps: TwitterPreviewSiteDeps,
): LinkPreviewSite {
  const expand = deps.expandTwitterLinks ?? expandTwitterLinks;
  const buildReplyPayloads = deps.buildVxTwitterReplyPayloads ?? buildTwitterReplyPayloads;
  return {
    hasLinks: (message) => extractXLinks(message.content).length > 0,
    open(message) {
      const targets = collectTwitterReplyTargets(extractXLinks(String(message.content || "")));
      return {
        hasTargets: targets.length > 0,
        shouldSuppress: () => targets.length > 0,
        async expand(run) {
          if (targets.length === 0) {
            return false;
          }
          await runStaged(run, async (initialSent) => {
            const steamLinks = await expand(message, targets, {
              db: ctx.db,
              replyExpansion: reply.replyExpansion,
              replyInitial: reply.replyInitial,
              onInitialSent: (links) => {
                run.nestedSteamLinks.push(...links);
                initialSent();
              },
              log: ctx.log,
              config: ctx.config,
              aiRouter: ctx.aiRouter,
              buildReplyPayloads,
            });
            run.nestedSteamLinks.push(...steamLinks);
          });
          return true;
        },
      };
    },
  };
}
