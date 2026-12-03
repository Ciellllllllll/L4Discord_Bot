import type { Message } from "discord.js";
import type { MessageAnalysisResult } from "./wrappedTypes.js";

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const LATE_NIGHT_END_HOUR = 5;
const MAX_TOKENS_PER_MESSAGE = 12;
const MAX_TOKEN_LENGTH = 24;
const MIN_TOKEN_LENGTH = 2;

const URL_REGEX = /https?:\/\/[^\s<>()]+/gi;
const CUSTOM_EMOJI_REGEX = /<a?:([a-zA-Z0-9_]{1,64}):(\d{15,22})>/g;
const UNICODE_EMOJI_REGEX = /\p{Extended_Pictographic}/gu;
const HIRAGANA_REGEX = /[\u3040-\u309F]/g;
const KATAKANA_REGEX = /[\u30A0-\u30FF]/g;
const KANJI_REGEX = /[\u4E00-\u9FFF\u3400-\u4DBF]/g;
const ASCII_LETTER_REGEX = /[A-Za-z]/g;
const DIGIT_REGEX = /[0-9０-９]/g;
const QUESTION_REGEX = /[?？]/g;
const EXCLAMATION_REGEX = /[!！]/g;
const TOKEN_EXTRACT_REGEX = /[一-龥々ヶァ-ヴー]{2,}|[A-Za-z0-9_]{3,}|[ぁ-ん]{3,}/g;
const GIF_DOMAIN_HINTS = ["tenor.com", "giphy.com", "klipy.com"];

const STOP_WORDS = new Set([
  "これ", "それ", "あれ", "どれ", "ここ", "そこ", "あそこ", "もの", "こと", "ため",
  "よう", "さん", "ちゃん", "くん", "です", "ます", "した", "して", "いる", "ある",
  "なる", "する", "できる", "ない", "から", "まで", "だけ", "けど", "けれど", "しかし",
  "でも", "そして", "それで", "だから", "ので", "のに", "って", "という", "みたい",
  "ほんと", "マジ", "まじ", "それな", "なるほど", "わかる", "ありがとう", "おはよう",
  "おやすみ", "よろしく", "お疲れ", "おつかれ", "http", "https", "www", "com", "net",
  "org", "the", "and", "for", "that", "this", "with", "you", "are", "from", "have",
]);

export type JstDateParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  weekday: number;
  dateJst: string;
};

// UTC の Date を JST の年・月・日・時・曜日に分解する。
export function getJstDateParts(date: Date): JstDateParts {
  const shifted = new Date(date.getTime() + JST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const weekday = shifted.getUTCDay();
  const paddedMonth = String(month).padStart(2, "0");
  const paddedDay = String(day).padStart(2, "0");

  return {
    year,
    month,
    day,
    hour,
    weekday,
    dateJst: `${year}-${paddedMonth}-${paddedDay}`,
  };
}

function countMatches(text: string, regex: RegExp): number {
  const matches = text.match(regex);
  return matches ? matches.length : 0;
}

function extractDomains(urls: string[]): string[] {
  const domains: string[] = [];
  for (const rawUrl of urls) {
    try {
      const parsed = new URL(rawUrl);
      const hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
      if (hostname.length > 0) {
        domains.push(hostname);
      }
    } catch {
      // 無効な URL 断片は無視する。
    }
  }
  return domains;
}

function extractExtension(filename: string | null | undefined): string {
  if (!filename) {
    return "unknown";
  }
  const dotIndex = filename.lastIndexOf(".");
  if (dotIndex < 0 || dotIndex === filename.length - 1) {
    return "none";
  }
  const extension = filename.slice(dotIndex + 1).toLowerCase().replace(/[^a-z0-9]/g, "");
  return extension.length > 0 ? extension.slice(0, 12) : "none";
}

function extractTokens(content: string): string[] {
  // URL・メンション・カスタム絵文字を除外してから頻出候補の語句を抜き出す。
  const cleaned = content
    .replace(URL_REGEX, " ")
    .replace(CUSTOM_EMOJI_REGEX, " ")
    .replace(/<@!?\d+>|<@&\d+>|<#\d+>/g, " ");

  const rawMatches = cleaned.match(TOKEN_EXTRACT_REGEX) ?? [];
  const tokens: string[] = [];

  for (const rawToken of rawMatches) {
    const normalized = rawToken.toLowerCase().trim();
    if (normalized.length < MIN_TOKEN_LENGTH || normalized.length > MAX_TOKEN_LENGTH) {
      continue;
    }
    if (STOP_WORDS.has(normalized) || /^\d+$/.test(normalized)) {
      continue;
    }
    if (/^(.)\1{2,}$/.test(normalized)) {
      continue;
    }
    tokens.push(normalized);
    if (tokens.length >= MAX_TOKENS_PER_MESSAGE) {
      break;
    }
  }
  return tokens;
}

// Discord メッセージから40項目以上の詳細テレメトリ特徴量を抽出する。
export function analyzeDiscordMessage(message: Message, now = message.createdAt): MessageAnalysisResult {
  const content = message.content ?? "";
  const jst = getJstDateParts(now);

  // 本文のテキスト構造と文字種を計測する。
  const charCount = [...content].length;
  const trimmed = content.trim();
  const wordCount = trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
  const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;
  const hiraganaCount = countMatches(content, HIRAGANA_REGEX);
  const katakanaCount = countMatches(content, KATAKANA_REGEX);
  const kanjiCount = countMatches(content, KANJI_REGEX);
  const asciiLetterCount = countMatches(content, ASCII_LETTER_REGEX);
  const digitCount = countMatches(content, DIGIT_REGEX);
  const questionMarkCount = countMatches(content, QUESTION_REGEX);
  const exclamationMarkCount = countMatches(content, EXCLAMATION_REGEX);
  const classifiedChars = hiraganaCount + katakanaCount + kanjiCount + asciiLetterCount + digitCount;
  const nonWhitespaceChars = [...content.replace(/\s/g, "")].length;
  const symbolCount = Math.max(0, nonWhitespaceChars - classifiedChars);

  // URL・ドメイン・GIF 判定を行う。
  const urls = content.match(URL_REGEX) ?? [];
  const domains = extractDomains(urls);
  let gifCount = 0;
  for (const domain of domains) {
    if (GIF_DOMAIN_HINTS.some((hint) => domain === hint || domain.endsWith(`.${hint}`))) {
      gifCount += 1;
    }
  }

  // 添付ファイルの種別・容量・拡張子を集計する。
  let attachmentCount = 0;
  let attachmentBytes = 0;
  let imageCount = 0;
  let videoCount = 0;
  let audioCount = 0;
  let fileCount = 0;
  const attachmentExtensions: string[] = [];

  for (const attachment of message.attachments.values()) {
    attachmentCount += 1;
    attachmentBytes += attachment.size ?? 0;
    const extension = extractExtension(attachment.name);
    attachmentExtensions.push(extension);
    const mime = (attachment.contentType ?? "").toLowerCase();
    if (extension === "gif" || mime === "image/gif") {
      gifCount += 1;
      imageCount += 1;
    } else if (mime.startsWith("image/") || ["png", "jpg", "jpeg", "webp", "bmp"].includes(extension)) {
      imageCount += 1;
    } else if (mime.startsWith("video/") || ["mp4", "mov", "webm", "mkv"].includes(extension)) {
      videoCount += 1;
    } else if (mime.startsWith("audio/") || ["mp3", "wav", "ogg", "m4a", "flac"].includes(extension)) {
      audioCount += 1;
    } else {
      fileCount += 1;
    }
  }

  // 絵文字・スタンプ・メンションを抽出する。
  const emojis: string[] = [];
  let customEmojiCount = 0;
  for (const match of content.matchAll(CUSTOM_EMOJI_REGEX)) {
    customEmojiCount += 1;
    const emojiName = match[1] ?? "custom";
    const emojiId = match[2] ?? "0";
    emojis.push(`custom:${emojiId}:${emojiName}`);
  }
  const unicodeMatches = content.replace(CUSTOM_EMOJI_REGEX, "").match(UNICODE_EMOJI_REGEX) ?? [];
  const unicodeEmojiCount = unicodeMatches.length;
  for (const unicodeEmoji of unicodeMatches) {
    emojis.push(`unicode:${unicodeEmoji}`);
  }

  const stickerCount = message.stickers.size;
  // リプライ先による自動メンションとの二重計上を防ぐため、本文中に明示記述されたユーザーメンションのみを抽出する。
  const explicitMentionIds = new Set<string>();
  for (const match of content.matchAll(/<@!?(\d{15,22})>/g)) {
    const mentionedId = match[1];
    if (mentionedId && mentionedId !== message.author.id) {
      explicitMentionIds.add(mentionedId);
    }
  }
  const mentionedUserIds = [...explicitMentionIds];
  const mentionUserCount = mentionedUserIds.length;
  const mentionRoleCount = message.mentions.roles.size;
  const mentionEveryone = message.mentions.everyone;
  const tokens = extractTokens(content);

  return {
    charCount,
    wordCount,
    lineCount,
    hiraganaCount,
    katakanaCount,
    kanjiCount,
    asciiLetterCount,
    digitCount,
    symbolCount,
    questionMarkCount,
    exclamationMarkCount,
    urlCount: urls.length,
    domains,
    attachmentCount,
    attachmentBytes,
    imageCount,
    videoCount,
    audioCount,
    fileCount,
    attachmentExtensions,
    stickerCount,
    gifCount,
    customEmojiCount,
    unicodeEmojiCount,
    emojis,
    mentionUserCount,
    mentionRoleCount,
    mentionEveryone,
    mentionedUserIds,
    hourJst: jst.hour,
    weekdayJst: jst.weekday,
    monthJst: jst.month,
    dateJst: jst.dateJst,
    yearJst: jst.year,
    isLateNight: jst.hour >= 0 && jst.hour < LATE_NIGHT_END_HOUR,
    tokens,
  };
}
