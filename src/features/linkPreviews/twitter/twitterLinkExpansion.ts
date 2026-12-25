import type { ExpansionReply } from "../shared/linkExpansionTracker.js";
import {
  MessageFlags,
  type APIMessageTopLevelComponent,
  type Message,
  type MessageCreateOptions,
} from "discord.js";
import type { CoreDeps } from "../../../core/deps.js";
import type { AppConfig } from "../../../core/config.js";
import type { AiProviderRouter } from "../../ai/aiProviderRouter.js";
import type { PreviewDocument } from "../shared/previewDocument.js";
import { buildTranslatedPreview, type PreviewPipelineState } from "../shared/previewPipeline.js";
import { isRetryablePreview, isTransientPreviewFailure, markRetryablePreview } from "../shared/previewMediaDownload.js";
import { buildPreviewComponents } from "../shared/previewRenderer.js";
import {
  createInitialPrefix,
  startStagedBuild,
  type ExpansionInitialReply,
} from "../shared/stagedPreview.js";
import { savePreviewTranslationState } from "../shared/previewStateRepository.js";
import {
  translatePreviewDocument,
  type PreviewDocumentTranslations,
} from "../shared/previewTranslationGate.js";
import {
  collectTwitterReplyTargets,
  fetchFixTweetPreview,
  tweetPreviewToDocument,
  type FetchLike,
  type TweetPreview,
  type TwitterReplyTarget,
} from "./twitterPreviewSource.js";
import { compactText } from "../shared/urlUtils.js";
import { extractSteamLinks } from "../steam/steamPreviewSource.js";

type LoggerLike = {
  warn: (obj: unknown, msg?: string) => void;
};

export type TwitterPreviewPayload = {
  embeds: [];
  flags: MessageFlags.IsComponentsV2;
  components: APIMessageTopLevelComponent[];
  allowedMentions: { parse: []; repliedUser: false };
  previewState?: PreviewPipelineState;
  detectedSteamLinks?: string[];
};

export type TwitterReplyPayload = MessageCreateOptions & {
  previewState?: PreviewPipelineState;
};

export type TwitterReplyBuildOptions = {
  fetcher?: FetchLike;
  config?: Pick<AppConfig, "DEEPSEEK_API_KEY"> & Partial<AppConfig>;
  log?: LoggerLike;
  aiRouter?: AiProviderRouter;
  guildId?: string;
  translate?: (document: PreviewDocument) => Promise<PreviewDocumentTranslations>;
  /** 投稿を取得できた時点で、翻訳前のカードを渡す */
  onInitial?: (payloads: TwitterReplyPayload[]) => void;
  translateTweet?: (tweet: TweetPreview) => Promise<PreviewDocumentTranslations>;
};

export function buildTwitterFallbackReply(vxUrls: readonly string[]): MessageCreateOptions {
  return {
    content: vxUrls.join("\n"),
    flags: MessageFlags.SuppressEmbeds,
    allowedMentions: { parse: [], repliedUser: false },
  };
}

function compactQuoteTranslation(bundle: PreviewDocumentTranslations): PreviewDocumentTranslations {
  const quote = bundle.translations.quote;
  if (!quote) return bundle;
  return {
    ...bundle,
    translations: {
      ...bundle.translations,
      quote: { ...quote, translatedText: compactText(quote.translatedText, 180) },
    },
  };
}

async function translateForTwitter(
  document: ReturnType<typeof tweetPreviewToDocument>,
  tweet: TweetPreview,
  options: TwitterReplyBuildOptions,
): Promise<PreviewDocumentTranslations> {
  try {
    if (options.translateTweet) return compactQuoteTranslation(await options.translateTweet(tweet));
    if (options.translate) return compactQuoteTranslation(await options.translate(document));
    if (!options.config) return { translations: {} };
    return compactQuoteTranslation(await translatePreviewDocument(document, {
      config: options.config,
      log: options.log,
      router: options.aiRouter,
      guildId: options.guildId,
    }));
  } catch (err) {
    options.log?.warn({ reason: "request_or_response_error", err: String(err) }, "twitter preview translation skipped");
    return { translations: {} };
  }
}

export async function buildTwitterReplyPayloads(
  targetsOrLinks: readonly TwitterReplyTarget[] | readonly string[],
  options: TwitterReplyBuildOptions = {},
): Promise<TwitterReplyPayload[]> {
  const targets = typeof targetsOrLinks[0] === "string"
    ? collectTwitterReplyTargets(targetsOrLinks as readonly string[])
    : targetsOrLinks as readonly TwitterReplyTarget[];
  // 先頭から準備できたカードを、増えるたびに onInitial へ渡す
  const notifyInitial = createInitialPrefix<TwitterReplyPayload>(options.onInitial);
  const preparedPromises = targets.map(async (target): Promise<{
    initial: TwitterReplyPayload;
    finish?: () => Promise<TwitterPreviewPayload>;
  }> => {
    if (!target.statusId || !target.screenName) return { initial: buildTwitterFallbackReply([target.vxUrl]) };
    const result = await fetchFixTweetPreview(
      { id: target.statusId, screenName: target.screenName },
      options.fetcher,
    );
    if (result.status !== "ok") {
      const fallback = buildTwitterFallbackReply([target.vxUrl]);
      return { initial: isTransientPreviewFailure(result.reason) ? markRetryablePreview(fallback) : fallback };
    }
    const document = tweetPreviewToDocument(result.tweet);
    const detectedSteamLinks = extractSteamLinks([
      result.tweet.text,
      result.tweet.quote?.text ?? "",
    ].join("\n"));
    const payload = (components: APIMessageTopLevelComponent[], state?: PreviewPipelineState): TwitterPreviewPayload => ({
      embeds: [],
      flags: MessageFlags.IsComponentsV2,
      components,
      allowedMentions: { parse: [], repliedUser: false },
      ...(state ? { previewState: state } : {}),
      ...(detectedSteamLinks.length > 0 ? { detectedSteamLinks } : {}),
    });
    return {
      initial: payload(buildPreviewComponents(document, { translations: {} })),
      finish: async () => {
        const built = await buildTranslatedPreview(document, {
          translate: async () => await translateForTwitter(document, result.tweet, options),
        });
        return payload(built.components, built.state);
      },
    };
  });
  const prepared = await Promise.all(preparedPromises.map((promise, index) =>
    promise.then((item) => {
      notifyInitial(index, item.initial);
      return item;
    })));
  const finals = Promise.all(prepared.map(async ({ initial, finish }) => finish ? await finish() : initial));
  return await finals;
}

type TwitterExpansionDeps = {
  replyExpansion?: ExpansionReply;
  replyInitial?: ExpansionInitialReply;
  /** 先出しが済んだ時点で、見つかった Steam リンクを渡す */
  onInitialSent?: (steamLinks: string[]) => void;
  db: CoreDeps["db"];
  log: LoggerLike;
  config?: AppConfig;
  aiRouter?: AiProviderRouter;
  buildReplyPayloads?: typeof buildTwitterReplyPayloads;
  saveState?: typeof savePreviewTranslationState;
};

export async function expandTwitterLinks(
  message: Message,
  targets: readonly TwitterReplyTarget[],
  deps: TwitterExpansionDeps,
): Promise<string[]> {
  const build = deps.buildReplyPayloads ?? buildTwitterReplyPayloads;
  const { replyInitial } = deps;
  const staged = startStagedBuild<TwitterReplyPayload>((onInitial) => build(targets, {
    ...(replyInitial ? { onInitial } : {}),
    ...(deps.config ? { config: deps.config } : {}),
    log: deps.log,
    aiRouter: deps.aiRouter,
    guildId: message.guildId ?? deps.config?.GUILD_ID,
  }));
  const initialPayloads = await staged.initial;
  const steamLinksOf = (items: readonly TwitterReplyPayload[]): string[] =>
    items.flatMap((payload) => (payload as TwitterPreviewPayload).detectedSteamLinks ?? []);
  let initialSent = false;
  if (initialPayloads && replyInitial) {
    // 下書きを全件送れたときだけ、完成形を待たずに次のサイトへ進む
    let draftedAll = true;
    for (let index = 0; index < targets.length; index += 1) {
      const payload = await staged.initialAt(index);
      if (!payload || staged.settled()) {
        draftedAll = false;
        break;
      }
      const { detectedSteamLinks: _links, ...replyPayload } = payload as TwitterPreviewPayload;
      const sent = await replyInitial(message, `twitter:${index}`, replyPayload);
      if (!sent) {
        draftedAll = false;
      }
    }
    if (draftedAll) {
      deps.onInitialSent?.(steamLinksOf(initialPayloads));
      initialSent = true;
    }
  }
  const payloads = await staged.final;
  const detectedSteamLinks: string[] = [];
  for (const [index, payload] of payloads.entries()) {
    try {
      const previewState = (payload as TwitterPreviewPayload).previewState;
      detectedSteamLinks.push(...((payload as TwitterPreviewPayload).detectedSteamLinks ?? []));
      const { previewState: _previewState, detectedSteamLinks: _detectedSteamLinks, ...replyPayload } = payload as TwitterPreviewPayload;
      const reply = await (deps.replyExpansion?.(
        message, `twitter:${index}`, replyPayload, undefined, { retry: isRetryablePreview(payload) },
      ) ?? message.reply(replyPayload));
      if (!previewState || !message.guildId) continue;
      try {
        await (deps.saveState ?? savePreviewTranslationState)(deps.db, {
          version: 1,
          messageId: reply.id,
          guildId: message.guildId,
          channelId: message.channelId,
          sourceUrl: previewState.document.url,
          ...previewState,
        });
      } catch (err) {
        deps.log.warn({ err: String(err), messageId: reply.id }, "twitter preview state save failed");
      }
    } catch (err) {
      deps.log.warn({ err: String(err) }, "twitter preview reply error");
    }
  }
  if (initialPayloads && replyInitial && !initialSent) {
    deps.onInitialSent?.(steamLinksOf(initialPayloads));
  }
  return detectedSteamLinks;
}
