import { extractGithubEmbedImageUrls, extractGithubLinksFromMessage } from "../shared/linkExtraction.js";
import type { LinkPreviewHandlerDeps, LinkPreviewReplyDeps, LinkPreviewSite } from "../shared/linkPreviewSite.js";
import { runStaged, startStagedBuild, type StagedBuild } from "../shared/stagedPreview.js";
import {
  buildGithubReplyPayloads,
  isTransientGithubFailure,
  sendGithubLinkExpansion,
  type GithubPreviewBuildResult,
} from "./githubLinkExpansion.js";
import { collectGithubReplyTargets } from "./githubPreviewSource.js";

export type GithubPreviewSiteDeps = { buildGithubReplyPayloads?: typeof buildGithubReplyPayloads };

// リンクプレビュー: GitHub。取得できたときだけ公式 Embed を抑制するので、抑制の前にカードを作る。
export function createGithubPreviewSite(
  ctx: LinkPreviewHandlerDeps,
  reply: LinkPreviewReplyDeps,
  deps: GithubPreviewSiteDeps,
): LinkPreviewSite {
  const buildReplyPayloads = deps.buildGithubReplyPayloads ?? buildGithubReplyPayloads;
  return {
    hasLinks: (message) => extractGithubLinksFromMessage(message).length > 0,
    open(message) {
      const targets = collectGithubReplyTargets(extractGithubLinksFromMessage(message));
      const imageUrlByCanonicalUrl = extractGithubEmbedImageUrls(message);
      let results: GithubPreviewBuildResult[] = [];
      let staged: StagedBuild<GithubPreviewBuildResult> | undefined;
      return {
        hasTargets: targets.length > 0,
        async build() {
          if (targets.length === 0) {
            return;
          }
          staged = startStagedBuild<GithubPreviewBuildResult>(
            (onInitial) => buildReplyPayloads(targets, {
              ...(reply.replyInitial ? { onInitial } : {}),
              token: ctx.config.GITHUB_API_TOKEN,
              config: ctx.config,
              log: ctx.log,
              aiRouter: ctx.aiRouter,
              guildId: message.guildId ?? ctx.config.GUILD_ID,
              imageUrlByCanonicalUrl,
            }).catch((error: unknown): GithubPreviewBuildResult[] => {
              ctx.log.warn({ error: String(error) }, "github preview build failed");
              return [];
            }),
            (result) => result.status === "success",
          );
          results = await staged.initial ?? await staged.final;
        },
        shouldSuppress: () => results.some((result) => result.status === "success"),
        async expand(run) {
          if (results.length > 0 && run.showCards) {
            await runStaged(run, async (initialSent) => {
              // 下書きを全件送れたときだけ次のサイトへ進む
              let draftedAll = false;
              if (reply.replyInitial) {
                draftedAll = true;
                for (let index = 0; index < targets.length; index += 1) {
                  const result = await staged?.initialAt(index);
                  if (!result || staged?.settled()) {
                    draftedAll = false;
                    break;
                  }
                  const sent = await reply.replyInitial(message, `github:${index}`, result.payload);
                  if (!sent) {
                    draftedAll = false;
                  }
                }
                if (draftedAll) {
                  initialSent();
                }
              }
              await sendGithubLinkExpansion(message, await staged?.final ?? results, {
                db: ctx.db,
                replyExpansion: reply.replyExpansion,
                config: ctx.config,
                log: ctx.log,
                aiRouter: ctx.aiRouter,
              }, { includeFailures: true });
              if (reply.replyInitial && !draftedAll) {
                initialSent();
              }
            });
          } else if (results.some((result) => result.status === "error" && isTransientGithubFailure(result.reason))) {
            await reply.deferExpansion(message, "github:retry");
          }
          return results.length > 0;
        },
      };
    },
  };
}
