import type { Message } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import type { AiProviderRouter } from "../ai/aiProviderRouter.js";
import { analyzeMorph, analyzeSenryu } from "../japaneseAnalysis/japaneseAnalysisClient.js";
import { pacchiAiFinalCheck } from "./pacchiAiFinalCheck.js";
import { extractPhrase, extractWords, isLearnableMessage } from "./pacchiFilters.js";
import { buildPacchiGeneratedReply } from "./pacchiGenerator.js";
import { buildPacchiChatReply } from "./pacchiTinyAi.js";
import { buildSentencePattern, toLearnableLexiconTokens } from "./pacchiJapaneseLearning.js";
import { createPacchiRepositoryForContext, type PacchiRepositoryLike } from "./pacchiRepository.js";
import { appendRandomEmojiAtEnd, buildPacchiReply, formatDuration, janken, RATE_CONFIG } from "./pacchiReply.js";
import { isUnsafeForPacchiLearning } from "./pacchiSafety.js";
import {
  extractJanken,
  extractNaturalPoem,
  extractTermQuestion,
  isWorkEnd,
  isWorkStart,
} from "./pacchiTriggers.js";
import { handleWorkEnd, handleWorkStart } from "./pacchiPrefix.js";
import { buildVerifiedPacchiPoem, pacchiVerifiedPoemFailureMessage } from "./pacchiPoem.js";
import type { PacchiLearnedEmoji } from "./pacchiTypes.js";

// pacchi のメッセージ処理が使う依存。
export type PacchiMessageDeps = Pick<CoreDeps, "config" | "log" | "client" | "mainPgPool"> & { aiRouter: AiProviderRouter };

const lastSpokeByChannel = new Map<string, number>();
const lastAutoReplyUserByChannel = new Map<string, string>();
const pendingChatChannels = new Set<string>();
const WIKIPEDIA_RANDOM_REPLY_CHANCE = 0.01;
const MAX_WIKIPEDIA_REPLY_LENGTH = 1200;

type PacchiReplyContext = {
  ctx: PacchiMessageDeps;
  repo: PacchiRepositoryLike;
  message: Message;
  guildId: string;
  content: string;
  replyEmoji: string | null;
};

type WikipediaSummary = {
  title?: string;
  extract?: string;
  content_urls?: {
    desktop?: {
      page?: string;
    };
    mobile?: {
      page?: string;
    };
  };
};

function isSelfAuthoredMessage(ctx: PacchiMessageDeps, message: Message): boolean {
  return message.author.bot || message.author.id === ctx.client.user?.id || Boolean(message.webhookId) || message.system;
}

async function sendPacchiReply(message: Message, content: string, emoji: string | null): Promise<void> {
  await message.reply({ content: appendRandomEmojiAtEnd(content, emoji), allowedMentions: { parse: [] } });
}

function canSpeak(channelId: string, cooldownSeconds: number): boolean {
  const last = lastSpokeByChannel.get(channelId) ?? 0;
  return Date.now() - last >= cooldownSeconds * 1000;
}

function markSpoke(channelId: string): void {
  lastSpokeByChannel.set(channelId, Date.now());
}

function wikipediaSummaryBaseUrl(ctx: PacchiMessageDeps): string {
  return ctx.config.PACCHI_WIKIPEDIA_API_BASE_URL.replace(/\/+$/, "");
}

function wikipediaRandomSummaryUrl(ctx: PacchiMessageDeps): string {
  const baseUrl = wikipediaSummaryBaseUrl(ctx);
  if (baseUrl.endsWith("/page/summary")) {
    return `${baseUrl.slice(0, -"/page/summary".length)}/page/random/summary`;
  }
  return `${baseUrl}/random`;
}

function formatWikipediaSummary(data: WikipediaSummary, fallbackTitle: string): string {
  const extract = data.extract?.replace(/\s+/g, " ").trim();
  if (!extract) return "ぱっちぃにはわからん";
  const short = extract.split("。").filter(Boolean).slice(0, 2).join("。");
  const link = data.content_urls?.desktop?.page ?? data.content_urls?.mobile?.page;
  return [
    `${data.title ?? fallbackTitle}: ${short}${short ? "。" : ""}`,
    link ? `記事: ${link}` : null,
  ].filter((line): line is string => Boolean(line)).join("\n");
}

async function fetchWikipediaSummary(url: string): Promise<WikipediaSummary | null> {
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) return null;
  return await response.json() as WikipediaSummary;
}

async function explainTerm(ctx: PacchiMessageDeps, term: string): Promise<string> {
  const baseUrl = ctx.config.PACCHI_WIKIPEDIA_API_BASE_URL.replace(/\/+$/, "");
  const url = `${baseUrl}/${encodeURIComponent(term)}`;
  try {
    const data = await fetchWikipediaSummary(url);
    if (!data) return "ぱっちぃにはわからん";
    return formatWikipediaSummary(data, term);
  } catch {
    return "ぱっちぃにはわからん";
  }
}

async function randomWikipediaReply(ctx: PacchiMessageDeps): Promise<string | null> {
  try {
    const data = await fetchWikipediaSummary(wikipediaRandomSummaryUrl(ctx));
    if (!data) return null;
    return `ぱっちぃ、これ見つけた\n${formatWikipediaSummary(data, data.title ?? "Wikipedia")}`;
  } catch {
    return null;
  }
}

function extractGuildSafeEmojis(message: Message): PacchiLearnedEmoji[] {
  const out = new Map<string, PacchiLearnedEmoji>();
  const customEmojiPattern = /<a?:([A-Za-z0-9_~]+):(\d+)>/g;
  for (const match of message.content.matchAll(customEmojiPattern)) {
    const id = match[2];
    const display = match[0];
    if (!id || !display) continue;
    if (!message.guild?.emojis.cache.has(id)) continue;
    out.set(`custom:${id}`, { key: `custom:${id}`, kind: "custom", display });
  }

  const unicodeMatches = message.content.match(/\p{Emoji_Presentation}|\p{Extended_Pictographic}/gu) ?? [];
  for (const display of unicodeMatches) {
    out.set(`unicode:${display}`, { key: `unicode:${display}`, kind: "unicode", display });
  }

  for (const sticker of message.stickers.values()) {
    if (!message.guild?.stickers.cache.has(sticker.id)) continue;
    out.set(`sticker:${sticker.id}`, { key: `sticker:${sticker.id}`, kind: "sticker", display: sticker.name });
  }

  return [...out.values()].slice(0, 10);
}

function isReplyEmojiAvailable(message: Message, emoji: string | null): boolean {
  if (!emoji) return false;
  const customMatch = emoji.match(/^<a?:[A-Za-z0-9_~]+:(\d+)>$/);
  if (!customMatch) return true;
  const id = customMatch[1];
  return Boolean(id && message.guild?.emojis.cache.has(id));
}

async function maybeAiCheckedPacchiReply(
  ctx: PacchiMessageDeps,
  repo: PacchiRepositoryLike,
  guildId: string,
  reply: string,
): Promise<string> {
  if (!ctx.config.PACCHI_AI_FINAL_CHECK_ENABLED) return reply;
  const accepted = await pacchiAiFinalCheck(ctx.aiRouter, guildId, ctx.log, reply);
  if (accepted) return reply;
  return buildPacchiReply(await repo.pickWord(guildId));
}

function extractPacchiSenryuSubmission(content: string): string | null {
  const trimmed = content.trim();
  const match = trimmed.match(/^ぱっちぃ\s*(?:575|川柳)\s*\n([\s\S]+)$/);
  if (!match) return null;
  const body = match[1]?.trim();
  if (!body) return null;
  return body;
}

async function tryHandlePacchiSenryuSubmission(
  ctx: PacchiMessageDeps,
  message: Message,
  repo: PacchiRepositoryLike,
  content: string,
  replyEmoji: string | null,
): Promise<boolean> {
  const submission = extractPacchiSenryuSubmission(content);
  if (!submission) return false;
  if (!ctx.config.JAPANESE_WORKER_ENABLED) {
    return false;
  }
  const result = await analyzeSenryu(submission, {
    baseUrl: ctx.config.JAPANESE_WORKER_URL,
    timeoutMs: ctx.config.JAPANESE_WORKER_TIMEOUT_MS,
  });
  if (!result.ok) {
    ctx.log.warn({ reason: result.reason, err: result.error }, "pacchi 575 worker failed");
    await sendPacchiReply(message, "575、いま数えられないかも", replyEmoji);
    return true;
  }
  if (!result.data.matched) {
    await sendPacchiReply(message, "575じゃないかも…ぼくの数えまちがいかも", replyEmoji);
    return true;
  }
  const phrases = result.data.phrases;
  await repo.saveSenryuSubmission({
    guildId: message.guildId!,
    channelId: message.channelId,
    messageId: message.id,
    authorId: message.author.id,
    kamigo: phrases[0]!,
    nakashichi: phrases[1]!,
    shimogo: phrases[2]!,
    formatted: result.data.text ?? phrases.join(" "),
    sourceContent: submission,
  });
  await sendPacchiReply(message, "575…できてる。たぶんすごい", replyEmoji);
  return true;
}

async function learnFromPacchiMessage(
  ctx: PacchiMessageDeps,
  repo: PacchiRepositoryLike,
  message: Message,
  guildId: string,
  content: string,
  learnEnabled: boolean,
  learnable: boolean,
): Promise<void> {
  if (!learnEnabled) return;
  if (!content.startsWith("!") && !content.startsWith("/")) {
    await repo.learnEmojis(guildId, extractGuildSafeEmojis(message));
  }
  // カスタム絵文字を含む文も「不適切」と判定されるため、絵文字の学習より後で確認する。
  if (!learnable || isUnsafeForPacchiLearning(content)) {
    return;
  }

  if (
    ctx.config.JAPANESE_WORKER_ENABLED &&
    ctx.config.PACCHI_LEARNING_ANALYZER === "go-worker"
  ) {
    const morph = await analyzeMorph(content, {
      baseUrl: ctx.config.JAPANESE_WORKER_URL,
      timeoutMs: ctx.config.JAPANESE_WORKER_TIMEOUT_MS,
    });
    if (morph.ok) {
      const lexiconTokens = toLearnableLexiconTokens(morph.data);
      await repo.learnMorph(guildId, lexiconTokens);
      if (ctx.config.PACCHI_PATTERN_LEARNING_ENABLED) {
        const pattern = buildSentencePattern(content, morph.data);
        if (pattern) await repo.learnSentencePattern(guildId, pattern);
      }
    } else {
      ctx.log.warn({ reason: morph.reason, err: morph.error }, "pacchi morph learning skipped");
    }
    return;
  }

  const words = extractWords(content);
  const phrase = extractPhrase(content);
  if (words.length > 0 || phrase) await repo.learn(guildId, words, phrase);
}

// 発言時刻と返信ログを記録する。自動返信時は連続反応防止のためユーザー ID も記録する。
async function recordPacchiReply(
  state: Pick<PacchiReplyContext, "repo" | "message" | "guildId">,
  trigger: string,
  loggedReply: string,
  rememberAutoReplyUser = false,
): Promise<void> {
  markSpoke(state.message.channelId);
  if (rememberAutoReplyUser) {
    lastAutoReplyUserByChannel.set(state.message.channelId, state.message.author.id);
  }
  await state.repo.touchSpoke(state.guildId);
  await state.repo.logReply(state.guildId, state.message.channelId, state.message.author.id, trigger, loggedReply);
}

// 返信を送信し、発言時刻と返信ログを記録する。
async function sendAndRecordPacchiReply(
  state: Pick<PacchiReplyContext, "repo" | "message" | "guildId" | "replyEmoji">,
  reply: string,
  trigger: string,
  rememberAutoReplyUser = false,
): Promise<void> {
  await sendPacchiReply(state.message, reply, state.replyEmoji);
  await recordPacchiReply(state, trigger, reply, rememberAutoReplyUser);
}

// 「おはよう」に対して睡眠記録を締め、睡眠時間に応じた返信を送る。
async function replyToWakeUp(state: PacchiReplyContext): Promise<void> {
  const sleep = await state.repo.endSleep(state.guildId, state.message.author.id);
  let reply = "いつ寝たかわからん";
  if (sleep) {
    if (sleep.durationSeconds < 300) {
      reply = `寝てないやん。${formatDuration(sleep.durationSeconds)}`;
    } else if (sleep.durationSeconds > 86_400) {
      reply = `寝すぎかもしれない。${formatDuration(sleep.durationSeconds)}`;
    } else {
      reply = `おはよう。${formatDuration(sleep.durationSeconds)} 寝てた`;
    }
  }
  await sendAndRecordPacchiReply(state, reply, "sleep_end");
}

// 指定された文字数パターンの詩を生成して返信する。
async function replyToPoemRequest(state: PacchiReplyContext, poemPattern: string): Promise<void> {
  const result = state.ctx.config.JAPANESE_WORKER_ENABLED
    ? await buildVerifiedPacchiPoem(
      poemPattern,
      (await state.repo.randomWords(state.guildId, 40)).map((word) => word.word),
      {
        baseUrl: state.ctx.config.JAPANESE_WORKER_URL,
        timeoutMs: state.ctx.config.JAPANESE_WORKER_TIMEOUT_MS,
      },
    )
    : { ok: false as const, reason: "worker_failed" as const, workerReason: undefined, error: undefined };
  if (!result.ok && result.reason === "worker_failed") {
    state.ctx.log.warn({ reason: result.workerReason, err: result.error }, "pacchi 575 generation worker failed");
  }
  const reply = result.ok ? result.poem : pacchiVerifiedPoemFailureMessage(result);
  await sendAndRecordPacchiReply(state, reply, "poem");
}

// 名前を呼ばれたときに返信を生成して送る。同じチャンネルでの二重生成は抑止する。
async function replyWhenCalled(state: PacchiReplyContext): Promise<boolean> {
  // 同じチャンネルで生成中なら返信しない。返信していないので、クールダウン中と
  // 同じく「未処理」として後続の処理へ渡す。
  if (pendingChatChannels.has(state.message.channelId)) {
    return false;
  }
  pendingChatChannels.add(state.message.channelId);
  try {
    const { repo, guildId, ctx, content } = state;
    const generated = await buildPacchiChatReply(repo, guildId, ctx.config, content, ctx.log, true);
    const reply = await maybeAiCheckedPacchiReply(ctx, repo, guildId, generated);
    await sendAndRecordPacchiReply(state, reply, "called");
    return true;
  } finally {
    pendingChatChannels.delete(state.message.channelId);
  }
}

// ランダムな Wikipedia 記事の要約を取得し、自動返信として送る。
async function replyWithRandomWikipedia(state: PacchiReplyContext): Promise<boolean> {
  const reply = await randomWikipediaReply(state.ctx);
  if (!reply) {
    return false;
  }
  await sendAndRecordPacchiReply(state, reply.slice(0, MAX_WIKIPEDIA_REPLY_LENGTH), "wikipedia_random", true);
  return true;
}

// 呼ばれていない会話へ確率で相槌の自動返信を送る。
async function replyWithBackchannel(
  state: PacchiReplyContext,
  speakRate: keyof typeof RATE_CONFIG,
): Promise<boolean> {
  const chance = RATE_CONFIG[speakRate].chance;
  const sameUser = lastAutoReplyUserByChannel.get(state.message.channelId) === state.message.author.id;
  const lengthFactor = state.content.length < 6 ? 0.25 : 1;
  if (sameUser || Math.random() >= chance * lengthFactor) {
    return false;
  }
  // 呼ばれていない返信では自作AIを使わない。相手の発言を入力にすると、
  // 発言をそのまま繰り返す返信になるため。
  const mode = state.ctx.config.PACCHI_GENERATION_MODE === "tiny-ai"
    ? "template"
    : state.ctx.config.PACCHI_GENERATION_MODE;
  const generated = await buildPacchiGeneratedReply(state.repo, state.guildId, mode);
  const reply = await maybeAiCheckedPacchiReply(state.ctx, state.repo, state.guildId, generated);
  await sendAndRecordPacchiReply(state, reply, "backchannel", true);
  return true;
}

export async function handlePacchiMessage(ctx: PacchiMessageDeps, message: Message): Promise<boolean> {
  if (isSelfAuthoredMessage(ctx, message)) return false;
  if (!message.guildId || message.guildId !== ctx.config.GUILD_ID) return false;

  const content = message.content.trim();
  if (!isExplicitPacchiTrigger(content)) {
    return false;
  }

  const repo = createPacchiRepositoryForContext(ctx);
  const settings = await repo.getSettings(message.guildId);
  const channel = await repo.getChannelSettings(settings, message.channelId);
  const learnable = isLearnableMessage(content, message.attachments.size > 0);

  // 学習は返信のおまけなので、DB や形態素解析の失敗で返信まで止めない。
  try {
    await learnFromPacchiMessage(ctx, repo, message, message.guildId, content, settings.enabled && channel.learnEnabled, learnable);
  } catch (err) {
    ctx.log.warn({ err }, "pacchi learning failed; continuing to reply");
  }

  try {
    const cooldownSeconds = settings.cooldownSeconds || RATE_CONFIG[settings.speakRate].cooldownSeconds;
    const pickedEmoji = await repo.pickEmoji(message.guildId);
    const replyEmoji = isReplyEmojiAvailable(message, pickedEmoji) ? pickedEmoji : null;

    if (!settings.enabled || !channel.talkEnabled) {
      return false;
    }

    const replyState: PacchiReplyContext = {
      ctx,
      repo,
      message,
      guildId: message.guildId,
      content,
      replyEmoji,
    };

    if (await tryHandlePacchiSenryuSubmission(ctx, message, repo, content, replyEmoji)) {
      await recordPacchiReply(replyState, "senryu_submit", "575");
      return true;
    }

    const jankenHand = extractJanken(content);
    if (jankenHand && canSpeak(message.channelId, cooldownSeconds)) {
      await sendAndRecordPacchiReply(replyState, janken(jankenHand), "janken");
      return true;
    }

    if (content.includes("おやすみ") && canSpeak(message.channelId, cooldownSeconds)) {
      await repo.startSleep(message.guildId, message.author.id);
      await sendAndRecordPacchiReply(replyState, "おやすみ。ぱっちぃが覚えた", "sleep_start");
      return true;
    }

    if (content.includes("おはよう") && canSpeak(message.channelId, cooldownSeconds)) {
      await replyToWakeUp(replyState);
      return true;
    }

    const term = extractTermQuestion(content);
    if (term && canSpeak(message.channelId, cooldownSeconds)) {
      const reply = (await explainTerm(ctx, term)).slice(0, MAX_WIKIPEDIA_REPLY_LENGTH);
      await sendAndRecordPacchiReply(replyState, reply, "term");
      return true;
    }

    const poemPattern = extractNaturalPoem(content);
    if (poemPattern && canSpeak(message.channelId, cooldownSeconds)) {
      await replyToPoemRequest(replyState, poemPattern);
      return true;
    }

    if (isWorkStart(content)) {
      return await handleWorkStart(message, ctx, "");
    }
    if (isWorkEnd(content)) {
      return await handleWorkEnd(message, ctx, "");
    }

    const called = content.includes("ぱっちぃ");
    if (called && canSpeak(message.channelId, cooldownSeconds)) {
      return await replyWhenCalled(replyState);
    }

    if (
      !called &&
      learnable &&
      settings.speakRate !== "silent" &&
      canSpeak(message.channelId, cooldownSeconds) &&
      Math.random() < WIKIPEDIA_RANDOM_REPLY_CHANCE
    ) {
      return await replyWithRandomWikipedia(replyState);
    }

    if (!called && learnable && settings.speakRate !== "silent" && canSpeak(message.channelId, cooldownSeconds)) {
      return await replyWithBackchannel(replyState, settings.speakRate);
    }
  } catch (err) {
    ctx.log.error({ err }, "pacchi message handler failed");
  }

  return false;
}

function isExplicitPacchiTrigger(content: string): boolean {
  return Boolean(
    extractPacchiSenryuSubmission(content) ||
    extractJanken(content) ||
    content.includes("おやすみ") ||
    content.includes("おはよう") ||
    extractTermQuestion(content) ||
    extractNaturalPoem(content) ||
    isWorkStart(content) ||
    isWorkEnd(content) ||
    content.includes("ぱっちぃ"),
  );
}
