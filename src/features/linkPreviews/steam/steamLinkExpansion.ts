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
import { SteamExchangeRateRepository } from "../../steam/steamExchangeRateRepository.js";
import { SteamStoreClient } from "../../steam/steamStoreClient.js";
import type { SteamStoreFetchOptions } from "../../steam/steamFreeTypes.js";
import type { SteamPagePreview } from "../../steam/steamStoreParsing.js";
import { buildTranslatedPreview, type PreviewPipelineState } from "../shared/previewPipeline.js";
import { isRetryablePreview, markRetryablePreview } from "../shared/previewMediaDownload.js";
import { buildPreviewComponents } from "../shared/previewRenderer.js";
import {
  createInitialPrefix,
  startStagedBuild,
  type ExpansionInitialReply,
} from "../shared/stagedPreview.js";
import { savePreviewTranslationState } from "../shared/previewStateRepository.js";
import {
  collectPreviewTranslationSegments,
  translatePreviewDocument,
  type PreviewDocumentTranslations,
} from "../shared/previewTranslationGate.js";
import { steamPreviewToDocument, type SteamReplyTarget } from "./steamPreviewSource.js";

const STEAM_RATING_JA: Record<string, string> = {
  "overwhelmingly positive": "圧倒的に好評",
  "very positive": "非常に好評",
  positive: "好評",
  "mostly positive": "やや好評",
  mixed: "賛否両論",
  "mostly negative": "やや不評",
  negative: "不評",
  "very negative": "非常に不評",
  "overwhelmingly negative": "圧倒的に不評",
  "no user reviews": "ユーザーレビューなし",
};

type LoggerLike = {
  warn: (obj: unknown, message?: string) => void;
};

export type SteamPreviewPayload = MessageCreateOptions & {
  embeds: [];
  flags: MessageFlags.IsComponentsV2;
  components: APIMessageTopLevelComponent[];
  allowedMentions: { parse: []; repliedUser: false };
  previewState?: PreviewPipelineState;
};

export type SteamPreviewBuildOptions = SteamStoreFetchOptions & {
  client?: Pick<SteamStoreClient, "fetchPagePreview">;
  mainPgPool?: CoreDeps["mainPgPool"];
  exchangeRate?: number | null | (() => Promise<number | null>);
  config?: Pick<AppConfig, "DEEPSEEK_API_KEY"> & Partial<AppConfig>;
  log?: LoggerLike;
  aiRouter?: AiProviderRouter;
  guildId?: string;
  /** ページを取得できた時点で、翻訳前のカードを渡す */
  onInitial?: (payloads: SteamPreviewPayload[]) => void;
  translate?: (document: ReturnType<typeof steamPreviewToDocument>) => Promise<PreviewDocumentTranslations>;
};

function fallbackPreview(target: SteamReplyTarget): SteamPagePreview {
  return {
    canonicalUrl: target.canonicalUrl,
    ...(target.appid ? { appid: target.appid } : {}),
    title: "Steamページ",
    body: "",
    price: { kind: "unknown" },
    rating: {},
  };
}

async function resolveExchangeRate(options: SteamPreviewBuildOptions): Promise<number | null> {
  if (typeof options.exchangeRate === "function") return await options.exchangeRate();
  if (typeof options.exchangeRate === "number") return options.exchangeRate;
  if (!options.mainPgPool) return null;
  try {
    return await new SteamExchangeRateRepository(options.mainPgPool, options.log).getLatestSuccessfulRate();
  } catch (error) {
    options.log?.warn({ error: String(error) }, "steam exchange rate lookup failed");
    return null;
  }
}

async function translateDocument(
  document: ReturnType<typeof steamPreviewToDocument>,
  options: SteamPreviewBuildOptions,
): Promise<PreviewDocumentTranslations> {
  try {
    const translated = options.translate
      ? await options.translate(document)
      : options.config
        ? await translatePreviewDocument(document, {
            config: options.config,
            log: options.log,
            router: options.aiRouter,
            guildId: options.guildId,
          })
        : { translations: {} };
    const aiRating = translated.translations.rating;
    if (aiRating?.shouldTranslate && aiRating.translatedText.trim()) return translated;
    const originalRating = collectPreviewTranslationSegments(document).rating;
    const fallback = originalRating && STEAM_RATING_JA[originalRating.toLowerCase()];
    return fallback ? {
      ...translated,
      translations: {
        ...translated.translations,
        rating: {
          shouldTranslate: true,
          sourceLanguage: "en",
          confidence: 1,
          translatedText: fallback,
        },
      },
    } : translated;
  } catch (error) {
    options.log?.warn({ error: String(error) }, "steam preview translation skipped");
    return { translations: {} };
  }
}

export async function buildSteamReplyPayloads(
  targets: readonly SteamReplyTarget[],
  options: SteamPreviewBuildOptions = {},
): Promise<SteamPreviewPayload[]> {
  const client = options.client ?? new SteamStoreClient(options.log);
  const exchangeRate = await resolveExchangeRate(options);
  // 先頭から準備できたカードを、増えるたびに onInitial へ渡す
  const notifyInitial = createInitialPrefix<SteamPreviewPayload>(options.onInitial);
  const preparedPromises = targets.slice(0, 5).map(async (target) => {
    let preview: SteamPagePreview;
    let fetchFailed = false;
    try {
      preview = await client.fetchPagePreview(target.canonicalUrl, {
        signal: options.signal,
        fetcher: options.fetcher,
      });
    } catch (error) {
      options.log?.warn({ error: String(error), url: target.canonicalUrl }, "steam page preview fetch failed");
      preview = fallbackPreview(target);
      fetchFailed = true;
    }
    const document = steamPreviewToDocument(preview, exchangeRate);
    const payload = (components: APIMessageTopLevelComponent[], state?: PreviewPipelineState): SteamPreviewPayload => {
      const value: SteamPreviewPayload = {
        embeds: [],
        flags: MessageFlags.IsComponentsV2,
        components,
        allowedMentions: { parse: [], repliedUser: false },
        ...(state ? { previewState: state } : {}),
      };
      // 取得に失敗した仮のカードは、追跡中の展開では定期確認で作り直す。
      return fetchFailed ? markRetryablePreview(value) : value;
    };
    return {
      initial: payload(buildPreviewComponents(document, { translations: {} })),
      finish: async () => {
        const built = await buildTranslatedPreview(document, {
          translate: async () => await translateDocument(document, options),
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
  const finals = Promise.all(prepared.map(({ finish }) => finish()));
  return await finals;
}

export type SendSteamExpansionDeps = {
  replyExpansion?: ExpansionReply;
  replyInitial?: ExpansionInitialReply;
  onInitialSent?: () => void;
  db: CoreDeps["db"];
  mainPgPool?: CoreDeps["mainPgPool"];
  config: AppConfig;
  log: LoggerLike;
  aiRouter?: AiProviderRouter;
  buildReplyPayloads?: typeof buildSteamReplyPayloads;
  saveState?: typeof savePreviewTranslationState;
};

export async function sendSteamLinkExpansion(
  message: Message,
  targets: readonly SteamReplyTarget[],
  deps: SendSteamExpansionDeps,
): Promise<void> {
  const build = deps.buildReplyPayloads ?? buildSteamReplyPayloads;
  const { replyInitial } = deps;
  const staged = startStagedBuild<SteamPreviewPayload>((onInitial) => build(targets, {
    ...(replyInitial ? { onInitial } : {}),
    mainPgPool: deps.mainPgPool,
    config: deps.config,
    log: deps.log,
    aiRouter: deps.aiRouter,
    guildId: message.guildId ?? deps.config.GUILD_ID,
  }));
  const initialPayloads = await staged.initial;
  let initialSent = false;
  if (initialPayloads && replyInitial) {
    // 先頭から全件の先出しを試したら、完成形を待たずに次のサイトへ進む。
    // すでにカードがある作り直しや先出しの失敗でも進む。完成が先に済んだときだけ、完成形を送ってから進む
    let triedAll = true;
    for (let index = 0; index < targets.slice(0, 5).length; index += 1) {
      const payload = await staged.initialAt(index);
      if (!payload || staged.settled()) {
        triedAll = false;
        break;
      }
      await replyInitial(message, `steam:${index}`, payload);
    }
    if (triedAll) {
      deps.onInitialSent?.();
      initialSent = true;
    }
  }
  const payloads = await staged.final;
  for (const [index, payload] of payloads.entries()) {
    try {
      const previewState = payload.previewState;
      const { previewState: _previewState, ...replyPayload } = payload;
      const reply = await (deps.replyExpansion?.(
        message, `steam:${index}`, replyPayload, undefined, { retry: isRetryablePreview(payload) },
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
      } catch (error) {
        deps.log.warn({ error: String(error), messageId: reply.id }, "steam preview state save failed");
      }
    } catch (error) {
      deps.log.warn({ error: String(error) }, "steam preview reply error");
    }
  }
  if (initialPayloads && replyInitial && !initialSent) {
    deps.onInitialSent?.();
  }
}
