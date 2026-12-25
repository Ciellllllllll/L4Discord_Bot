import type { LinkPreviewHandlerDeps, LinkPreviewReplyDeps, LinkPreviewSite } from "../shared/linkPreviewSite.js";
import { runStaged, startStagedBuild, type StagedBuild } from "../shared/stagedPreview.js";
import { buildWebFailurePayload, buildWebReplyPayloads, sendWebLinkExpansion, type WebPreviewBuildResult } from "./webLinkExpansion.js";
import { collectWebReplyTargets, extractWebLinks, MAX_WEB_PREVIEWS } from "./webPreviewSource.js";

export type WebPreviewSiteDeps = { buildWebReplyPayloads?: typeof buildWebReplyPayloads };

// リンクプレビュー: 汎用のリンク。取得できたときだけ公式 Embed を抑制するので、抑制の前にカードを作る。
export function createWebPreviewSite(
  ctx: LinkPreviewHandlerDeps,
  reply: LinkPreviewReplyDeps,
  deps: WebPreviewSiteDeps,
): LinkPreviewSite {
  const buildReplyPayloads = deps.buildWebReplyPayloads ?? buildWebReplyPayloads;
  return {
    hasLinks: (message) => collectWebReplyTargets(extractWebLinks(message.content)).length > 0,
    open(message) {
      const allTargets = collectWebReplyTargets(extractWebLinks(String(message.content || "")));
      const targets = allTargets.slice(0, MAX_WEB_PREVIEWS);
      const overflow = allTargets.slice(MAX_WEB_PREVIEWS);
      let results: WebPreviewBuildResult[] = [];
      let staged: StagedBuild<WebPreviewBuildResult> | undefined;
      return {
        hasTargets: targets.length > 0,
        async build() {
          if (targets.length === 0) {
            return;
          }
          staged = startStagedBuild<WebPreviewBuildResult>(
            (onInitial) => buildReplyPayloads(targets, {
              ...(reply.replyInitial ? { onInitial } : {}),
              config: ctx.config,
              log: ctx.log,
              aiRouter: ctx.aiRouter,
              guildId: message.guildId ?? ctx.config.GUILD_ID,
            }).catch((error: unknown): WebPreviewBuildResult[] => {
              ctx.log.warn({ error: String(error) }, "web preview build failed");
              return [];
            }),
            (result) => result.status === "success",
          );
          results = await staged.initial ?? await staged.final;
        },
        shouldSuppress: () => results.some((result) => result.status === "success"),
        async expand(run) {
          // 抑制した投稿では、取得できなかったリンクも Embed の代わりのカードを出す
          // （抑制していなければカードを出さず、公式の Embed を残す）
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
                  const sent = await reply.replyInitial(message, `web:${index}`,
                    result.status === "success" ? result.payload : buildWebFailurePayload(result.target));
                  if (!sent) {
                    draftedAll = false;
                  }
                }
                if (draftedAll) {
                  initialSent();
                }
              }
              await sendWebLinkExpansion(message, await staged?.final ?? results, {
                db: ctx.db,
                replyExpansion: reply.replyExpansion,
                log: ctx.log,
              }, { includeFailures: true, overflow });
              if (reply.replyInitial && !draftedAll) {
                initialSent();
              }
            });
          }
          return results.length > 0;
        },
      };
    },
  };
}
