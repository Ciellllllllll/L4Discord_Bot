import { MessageFlags, type Message } from "discord.js";
import type pino from "pino";
import { looksLikePrefixCommandLine } from "../../core/commandLike.js";
import { getGuildSettingsData } from "../../core/guildSettings.js";
import { createLinkPreviewSites, type LinkPreviewSiteDeps } from "./linkPreviewSites.js";
import { LateEmbedWatcher } from "./shared/lateEmbedWatcher.js";
import {
  extractGithubEmbedImageUrls,
  extractGithubLinks,
  extractInstagramLinks,
  extractTikTokLinks,
  extractXLinks,
  extractYouTubeLinks,
} from "./shared/linkExtraction.js";
import type {
  LinkPreviewHandlerDeps,
  LinkPreviewReplyDeps,
  LinkPreviewRun,
  LinkPreviewSession,
  LinkPreviewSite,
} from "./shared/linkPreviewSite.js";
import { refreshPreviewTranslationState } from "./shared/previewTranslationRefresh.js";

export {
  extractGithubEmbedImageUrls,
  extractGithubLinks,
  extractInstagramLinks,
  extractTikTokLinks,
  extractXLinks,
  extractYouTubeLinks,
  refreshPreviewTranslationState,
};
export type { LinkPreviewHandlerDeps } from "./shared/linkPreviewSite.js";

/**
 * Discord の公式 Embed はメッセージ作成後に遅れて生成されることがあり、最初の抑制の後から付くと残ってしまう。
 * プレビューのカードを送った後にメッセージを API から取り直し、Embed が残っていればもう一度抑制する。
 */
export async function suppressLateEmbeds(
  message: Pick<Message, "id" | "fetch">,
  log: Pick<pino.Logger, "warn">,
): Promise<void> {
  try {
    const latest = await message.fetch(true);
    if (latest.embeds.length > 0) await latest.suppressEmbeds(true);
  } catch (err) {
    log.warn({ err: String(err), messageId: message.id }, "late embed suppression failed");
  }
}

type LinkPreviewMessageHandlerDeps = Partial<LinkPreviewReplyDeps> & LinkPreviewSiteDeps & {
  suppressLateEmbeds?: (message: Message) => Promise<void>;
  /** 抑制した後に遅れて付く公式 Embed を messageUpdate で監視する。null なら監視しない */
  lateEmbedWatcher?: Pick<LateEmbedWatcher, "watch" | "unwatch"> | null;
};

type MessageUpdateSource = ConstructorParameters<typeof LateEmbedWatcher>[0];

function hasMessageUpdateEvents(client: unknown): client is MessageUpdateSource {
  const candidate = client as { on?: unknown; off?: unknown } | null | undefined;
  return typeof candidate?.on === "function" && typeof candidate.off === "function";
}

export class LinkPreviewMessageHandler {
  private readonly sites: LinkPreviewSite[];
  private readonly suppressLateEmbeds: (message: Message) => Promise<void>;
  private readonly lateEmbedWatcher: Pick<LateEmbedWatcher, "watch" | "unwatch"> | null;
  private readonly tracked: boolean;

  constructor(private readonly ctx: LinkPreviewHandlerDeps, deps: LinkPreviewMessageHandlerDeps = {}) {
    this.tracked = Boolean(deps.replyExpansion);
    this.sites = createLinkPreviewSites(ctx, {
      replyExpansion: deps.replyExpansion ?? ((message, _key, payload) => message.reply(payload)),
      ...(deps.replyInitial ? { replyInitial: deps.replyInitial } : {}),
      deferExpansion: deps.deferExpansion ?? (async () => undefined),
    }, deps);
    this.suppressLateEmbeds = deps.suppressLateEmbeds ?? ((message) => suppressLateEmbeds(message, this.ctx.log));
    this.lateEmbedWatcher = deps.lateEmbedWatcher !== undefined
      ? deps.lateEmbedWatcher
      : hasMessageUpdateEvents(ctx.client) ? new LateEmbedWatcher(ctx.client, ctx.log) : null;
  }

  /** 展開が無くなった投稿の公式 Embed を戻す。抑制していなければ何もしない。 */
  async releaseEmbeds(message: Message): Promise<void> {
    this.lateEmbedWatcher?.unwatch(message.id);
    if (message.flags?.has(MessageFlags.SuppressEmbeds)) await message.suppressEmbeds(false);
  }

  hasLinks(message: Message): boolean {
    if (message.author?.bot || message.guildId !== this.ctx.config.GUILD_ID || looksLikePrefixCommandLine(message.content)) return false;
    return this.sites.some((site) => site.hasLinks(message));
  }

  async onMessage(message: Message): Promise<void> {
    if (message.author?.bot || !message.guild || message.guild.id !== this.ctx.config.GUILD_ID) return;
    if (looksLikePrefixCommandLine(message.content)) return;
    const settings = await getGuildSettingsData(this.ctx.db, message.guild.id);
    if (settings.auto_reply_excluded_channel_ids?.includes(message.channelId)) return;

    const sessions = this.sites.map((site) => site.open(message));
    if (!sessions.some((session) => session.hasTargets)) {
      return;
    }

    // 公式 Embed を抑制する前に済ませる準備と、カードの生成を同時に進める。
    // build の失敗は結果で受け取り、返すまで unhandledRejection にしない
    const builds = sessions.map(async (session): Promise<PromiseSettledResult<void>> => {
      try {
        await session.build?.();
        return { status: "fulfilled", value: undefined };
      } catch (reason: unknown) {
        return { status: "rejected", reason };
      }
    });
    const prepare = async (): Promise<void> => {
      for (const session of sessions) {
        await session.prepare?.();
      }
    };
    await prepare();
    const showCards = await this.waitForShowCards(sessions, builds);
    // 抑制の完了を待たずにカードを送る。抑制できたかは、遅れて付く Embed を確認するときに見る。
    const suppression = showCards ? this.suppressOfficialEmbeds(message) : Promise.resolve(false);
    const run: LinkPreviewRun = {
      showCards,
      nestedSteamLinks: [],
      backgroundTasks: [],
      finalTasks: [],
      recheckLateEmbeds: async () => {
        if (await suppression) await this.suppressLateEmbeds(message);
      },
    };

    // サイトの一覧の順番にカードを送る。
    let sentCardsHere = false;
    try {
      for (const [index, session] of sessions.entries()) {
        if (session.build) {
          const outcome = await builds[index];
          if (outcome.status === "rejected") {
            throw outcome.reason;
          }
        }
        if (await session.expand(run)) {
          sentCardsHere = true;
        }
      }
      await Promise.all(run.finalTasks);
    } catch (error) {
      // 失敗を伝える前に、残りのカードの完成を待つ（先に抜けると追跡が終わり、完成形を書けなくなる）
      await Promise.allSettled(this.tracked ? [...run.finalTasks, ...run.backgroundTasks] : run.finalTasks);
      throw error;
    }
    // カードを送り終えた後に、遅れて付いた公式 Embed が残っていないか確認する。
    // TikTok・Instagram だけのときはまだカードを送っていないので、それぞれの展開完了後に確認する
    if (sentCardsHere) {
      await run.recheckLateEmbeds();
    }
    if (this.tracked) await Promise.all(run.backgroundTasks);
  }

  // いずれかのサイトがカードを出すと決まるまで待つ
  // build が済んだサイトから順に判定する
  private waitForShowCards(
    sessions: readonly LinkPreviewSession[],
    builds: readonly Promise<PromiseSettledResult<void>>[],
  ): Promise<boolean> {
    if (sessions.some((session) => session.shouldSuppress())) {
      return Promise.resolve(true);
    }
    let remaining = builds.length;
    return new Promise((resolve, reject) => {
      for (const build of builds) {
        // 返り値は使わず、outcome で結果を受け取り未処理の拒否にしない
        void build.then((outcome) => {
          if (outcome.status === "rejected") {
            reject(outcome.reason);
            return;
          }
          if (sessions.some((session) => session.shouldSuppress())) {
            resolve(true);
            return;
          }
          remaining -= 1;
          if (remaining === 0) {
            resolve(false);
          }
        });
      }
    });
  }

  // 公式 Embed を抑制し、成功したかを返す。失敗した投稿（権限不足など）では、
  // 後から確認しても抑制できないので、遅れて付く Embed の確認もしない。
  private async suppressOfficialEmbeds(message: Message): Promise<boolean> {
    // 抑制との間に付いた Embed も取りこぼさないよう、抑制の前に messageUpdate の監視を始める
    this.lateEmbedWatcher?.watch(message);
    try {
      await message.suppressEmbeds(true);
      return true;
    } catch {
      this.lateEmbedWatcher?.unwatch(message.id);
      return false;
    }
  }
}
