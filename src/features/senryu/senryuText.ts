import type { Message } from "discord.js";
import type { SenryuCandidate } from "./senryuTypes.js";

export const DISCORD_TOKEN_PATTERN =
  /<@!?\d+>|<#\d+>|<@&\d+>|<a?:\w+:\d+>|https?:\/\/\S+/;

export const SPOILER_PATTERN = /\|\|.+?\|\|/;

export const KATAKANA_ONLY_PATTERN = /^[ァ-ヾ]+$/;

const SMALL_KANA = new Set(["ァ", "ィ", "ゥ", "ェ", "ォ", "ャ", "ュ", "ョ"]);

export function containsDiscordTokens(content: string): boolean {
  return DISCORD_TOKEN_PATTERN.test(content);
}

export function containsSpoiler(content: string): boolean {
  return SPOILER_PATTERN.test(content);
}

export function stripSpoilerMarkers(content: string): string {
  let s = content;
  let prev = "";
  while (s !== prev) {
    prev = s;
    s = s.replace(/\|\|(.+?)\|\|/g, "$1");
  }
  return s;
}

export function toFullWidthKana(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const code = c.codePointAt(0)!;
    if (code >= 0xff61 && code <= 0xff9f) {
      out += String.fromCodePoint(code - 0xff61 + 0x30a1);
    } else {
      out += c;
    }
  }
  return out;
}

export function normalizeSenryuText(content: string): string {
  const nfc = content.normalize("NFC");
  const kana = toFullWidthKana(nfc);
  // kuromoji が読み無しの空白トークンを出して 5-7-5 検出が途切れるのを防ぐため、句読点・括弧・空白を解析前に除去する。
  return kana.replace(/[\p{P}\p{Z}\p{Cf}]+/gu, "");
}

// 川柳検出で日本語の読みが付かない純 ASCII 文字列かを返す。
export function isPureAsciiText(text: string): boolean {
  return /^[\x00-\x7F]*$/.test(text);
}

// kuromoji の char.def では GROUP=1 の文字種が長く続くと未知語の候補が2乗に増える。
// 128 は 5-7-5 の 17 音より十分長く、測定では 128 以上で削減効果が頭打ちだった。
export const SENRYU_MAX_SAME_CHARACTER_RUN = 128;

// 区切りは Bot 内解析と補助サービス（kagome）の両方で読みが無く、読み飛ばされず、
// 5-7-5 の探索を切る必要がある。「ж」はその条件を満たすキリル文字。
// キリル文字の連続の途中でも文字種を変えるため、別文字種の「가」を添える。
const SENRYU_RUN_SEPARATOR = "ж가";

const KANJI_NUMERIC_PATTERN = /^[〇一二三四五六七八九十百千万億兆]$/u;
const HIRAGANA_RUN_PATTERN = /^[\u3041-\u309F]$/u;
const KATAKANA_RUN_PATTERN = /^[\u30A1-\u30FF\u31F0-\u31FF\uFF65-\uFF9F]$/u;
const HAN_RUN_PATTERN = /^[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]$/u;
const GREEK_RUN_PATTERN = /^\p{Script=Greek}$/u;
const CYRILLIC_RUN_PATTERN = /^\p{Script=Cyrillic}$/u;
const LATIN_RUN_PATTERN = /^\p{Script=Latin}$/u;
const NUMERIC_RUN_PATTERN = /^\p{N}$/u;

// 連続で未知語の候補が2乗に増える文字種だけを区切る。
// ひらがな（HIRAGANA）と通常の漢字（KANJI, GROUP なし）は区切っても速くならず、
// 普通のひらがな文を壊すため null を返す。
function senryuRunClass(ch: string): string | null {
  if (KANJI_NUMERIC_PATTERN.test(ch)) {
    return "kanjiNumeric";
  }
  if (HIRAGANA_RUN_PATTERN.test(ch) || HAN_RUN_PATTERN.test(ch)) {
    return null;
  }
  if (KATAKANA_RUN_PATTERN.test(ch)) {
    return "katakana";
  }
  if (GREEK_RUN_PATTERN.test(ch)) {
    return "greek";
  }
  if (CYRILLIC_RUN_PATTERN.test(ch)) {
    return "cyrillic";
  }
  if (LATIN_RUN_PATTERN.test(ch)) {
    return "latin";
  }
  if (NUMERIC_RUN_PATTERN.test(ch)) {
    return "numeric";
  }
  return "other";
}

// 川柳検出: 同じ文字種が上限を超えて続くところに区切りを入れ、形態素解析が長く止まるのを防ぐ。
// 解析にだけ使う文字列なので、保存や返信の文面には元の語だけが残る。
export function capLongCharacterRuns(normalized: string): string {
  let out = "";
  let previousClass: string | null = null;
  let runLength = 0;
  for (const ch of normalized) {
    const runClass = senryuRunClass(ch);
    if (runClass === null) {
      previousClass = null;
      runLength = 0;
      out += ch;
      continue;
    }
    if (runClass === previousClass) {
      runLength += 1;
    } else {
      previousClass = runClass;
      runLength = 1;
    }
    if (runLength > SENRYU_MAX_SAME_CHARACTER_RUN) {
      out += SENRYU_RUN_SEPARATOR;
      runLength = 1;
    }
    out += ch;
  }
  return out;
}

export function countAmbiguousInReading(reading: string): number {
  let n = 0;
  for (const ch of reading) {
    if (ch === "ッ" || ch === "ー") n += 1;
  }
  return n;
}

// ッ・ーは曖昧モーラとして別計上するため除外する。
export function countMora(reading: string): number {
  let n = 0;
  for (const ch of reading) {
    if (SMALL_KANA.has(ch)) continue;
    if (ch === "ッ" || ch === "ー") continue;
    if (/[ァ-ヾ]/.test(ch)) n += 1;
  }
  return n;
}

export async function replySenryu(
  message: Message,
  candidate: SenryuCandidate,
  spoiler: boolean,
): Promise<void> {
  const lines = spoiler
    ? [`川柳を検出しました。`, `||「${candidate.formatted}」||`]
    : [`川柳を検出しました。`, `「${candidate.formatted}」`];
  await message.reply({ content: lines.join("\n"), allowedMentions: { parse: [] } });
}
