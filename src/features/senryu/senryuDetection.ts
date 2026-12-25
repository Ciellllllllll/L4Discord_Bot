import type { Message } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import type { AiProviderRouter } from "../ai/aiProviderRouter.js";
import { analyzeSenryu } from "../japaneseAnalysis/japaneseAnalysisClient.js";
import { pickSenryuCandidate } from "./senryuDetector.js";
import {
  expandUnknownKatakanaTokens,
  fetchKuromojiTokens,
  initKuromojiTokenizer,
  isKuromojiTokenizerReady,
} from "./senryuKuromoji.js";
import { buildSenryuAiReviewUserBlock, reviewSenryuCandidateWithAi } from "./senryuAiReview.js";
import { buildSenryuReviewContextExcerpt } from "./senryuReviewContext.js";
import { senryuCandidateMatchesJsHaiku575 } from "./senryuJsHaikuVerify.js";
import type { KuromojiToken, SenryuCandidate } from "./senryuTypes.js";

// 川柳パイプラインが使う依存。AI 添削で aiRouter を使う。
export type SenryuServiceDeps = Pick<CoreDeps, "config" | "db" | "log"> & { aiRouter: AiProviderRouter };

// 1件のメッセージを処理する間、各段階へ渡すもの。
export type SenryuRun = {
  ctx: SenryuServiceDeps;
  message: Message;
  base: { guildId: string; channelId: string; messageId: string; authorId: string };
  logSkip: (reason: string) => void;
};

// 川柳の検出: Bot の中で文章を単語に分けて探す。
async function detectWithKuromoji(run: SenryuRun, normalized: string): Promise<SenryuCandidate | null> {
  const { ctx, message, base, logSkip } = run;
  const { log, config } = ctx;
  // 起動時に読み込んでいない場合は、初回の fallback でここで辞書を読み込む。
  await initKuromojiTokenizer(config.SENRYU_KUROMOJI_DICT_PATH, log);
  if (!isKuromojiTokenizerReady()) {
    log.warn(base, "senryu: kuromoji not ready");
    return null;
  }

  let tokens: KuromojiToken[];
  try {
    tokens = await fetchKuromojiTokens(normalized);
  } catch (err) {
    log.error({ ...base, err }, "senryu tokenize failed");
    return null;
  }

  try {
    tokens = await expandUnknownKatakanaTokens(tokens, fetchKuromojiTokens);
  } catch (err) {
    log.error({ ...base, err }, "senryu expand unknown katakana failed");
    return null;
  }

  const moraTolerance = config.SENRYU_MORA_TOLERANCE === 1 ? 1 : 0;
  const kuromojiCandidate = pickSenryuCandidate(tokens, {
    moraTolerance,
    bestCandidate: config.SENRYU_BEST_CANDIDATE,
  });
  if (!kuromojiCandidate) {
    return null;
  }

  if (config.SENRYU_JS_HAIKU_VERIFY_ENABLED) {
    if (!senryuCandidateMatchesJsHaiku575(tokens, kuromojiCandidate)) {
      logSkip("js_haiku_mismatch");
      return null;
    }
  }

  if (config.SENRYU_AI_REVIEW_ENABLED) {
    // API 失敗・JSON 不正時は ai.ok が false のため reject せず、検出結果どおり通過する
    const contextExcerpt = buildSenryuReviewContextExcerpt(normalized, kuromojiCandidate);
    const reviewBlock = buildSenryuAiReviewUserBlock(contextExcerpt, tokens, kuromojiCandidate);
    const ai = await reviewSenryuCandidateWithAi(config, ctx.aiRouter, message.guildId!, log, reviewBlock);
    if (ai.ok && ai.verdict === "reject") {
      log.info(
        {
          ...base,
          candidateFormatted: kuromojiCandidate.formatted,
          aiReviewMs: ai.ms,
        },
        "senryu ai review rejected",
      );
      return null;
    }
  }

  return kuromojiCandidate;
}

// 川柳の検出: 日本語解析ワーカーに問い合わせて探す。
async function detectWithWorker(run: SenryuRun, normalized: string): Promise<SenryuCandidate | null> {
  const { base, logSkip } = run;
  const { log, config } = run.ctx;
  if (!config.JAPANESE_WORKER_ENABLED) {
    logSkip("japanese_worker_disabled");
    return config.SENRYU_WORKER_FALLBACK_ENABLED ? await detectWithKuromoji(run, normalized) : null;
  }
  const result = await analyzeSenryu(normalized, {
    baseUrl: config.JAPANESE_WORKER_URL,
    timeoutMs: config.JAPANESE_WORKER_TIMEOUT_MS,
  });
  if (!result.ok) {
    log.warn({ ...base, reason: result.reason, err: result.error }, "senryu worker failed");
    return config.SENRYU_WORKER_FALLBACK_ENABLED ? await detectWithKuromoji(run, normalized) : null;
  }
  if (!result.data.matched) {
    return config.SENRYU_WORKER_FALLBACK_ON_NO_MATCH ? await detectWithKuromoji(run, normalized) : null;
  }
  const phrases = result.data.phrases;
  if (phrases.length !== 3) {
    log.warn({ ...base, workerResponse: result.data }, "senryu worker invalid phrases");
    return config.SENRYU_WORKER_FALLBACK_ENABLED ? await detectWithKuromoji(run, normalized) : null;
  }
  if (config.SENRYU_JS_HAIKU_VERIFY_ENABLED) {
    log.info(base, "senryu worker mode skips js-haiku verify");
  }
  if (config.SENRYU_AI_REVIEW_ENABLED) {
    log.info(base, "senryu worker mode skips ai review");
  }
  return {
    kamigo: phrases[0]!,
    nakashichi: phrases[1]!,
    shimogo: phrases[2]!,
    formatted: result.data.text ?? phrases.join(" "),
    tokenSpan: { start: 0, end: 0 },
    moraUsed: [5, 7, 5],
  };
}

// 設定された方法で川柳を探す。見つからないときは null を返す。
export async function detectSenryu(run: SenryuRun, normalized: string): Promise<SenryuCandidate | null> {
  return run.ctx.config.SENRYU_DETECTOR_MODE === "go-worker"
    ? await detectWithWorker(run, normalized)
    : await detectWithKuromoji(run, normalized);
}
