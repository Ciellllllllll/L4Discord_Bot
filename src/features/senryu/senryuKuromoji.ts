import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import kuromoji from "kuromoji";
import type { IpadicToken } from "kuromoji";
import type pino from "pino";
import type { CoreDeps } from "../../core/deps.js";
import { KATAKANA_ONLY_PATTERN } from "./senryuText.js";
import type { KuromojiToken } from "./senryuTypes.js";

const require = createRequire(import.meta.url);

// kuromoji のデフォルトは cwd 相対の dict/ のため、npm 同梱辞書へ固定する

function defaultKuromojiDictPath(): string {
  return join(dirname(require.resolve("kuromoji/package.json")), "dict");
}

let tokenizer: import("kuromoji").Tokenizer | null = null;
let tokenizerLoadPromise: Promise<void> | null = null;

export function isKuromojiTokenizerReady(): boolean {
  return tokenizer !== null;
}

// 辞書の読み込み処理。失敗しても例外を外へ出さず、ログだけ残す。
async function loadKuromojiTokenizer(
  dicPath: string | undefined,
  log: pino.Logger,
): Promise<void> {
  try {
    const resolvedDicPath = dicPath ?? defaultKuromojiDictPath();
    const builder = kuromoji.builder({ dicPath: resolvedDicPath });
    const built = await new Promise<import("kuromoji").Tokenizer>((resolve, reject) => {
      builder.build((err, t) => {
        if (err) {
          reject(err);
        } else {
          resolve(t);
        }
      });
    });
    tokenizer = built;
    log.info({ dicPath: resolvedDicPath }, "kuromoji tokenizer initialized");
  } catch (err) {
    tokenizer = null;
    log.error({ err }, "kuromoji tokenizer init failed (senryu disabled)");
  }
}

// 辞書の読み込みを1回だけ始める。2回目以降は同じ Promise を返し、失敗後も再試行しない。
export async function initKuromojiTokenizer(
  dicPath: string | undefined,
  log: pino.Logger,
): Promise<void> {
  if (!tokenizerLoadPromise) {
    tokenizerLoadPromise = loadKuromojiTokenizer(dicPath, log);
  }
  await tokenizerLoadPromise;
}

// 起動時に kuromoji 辞書を読み込む必要があるか。
// go-worker モードでは、通常の判定が worker だけで完結するなら fallback の初回まで読み込まない。
export function shouldLoadKuromojiAtStartup(
  config: Pick<
    CoreDeps["config"],
    | "SENRYU_DETECTOR_MODE"
    | "SENRYU_WORKER_FALLBACK_ON_NO_MATCH"
    | "SENRYU_WORKER_FALLBACK_ENABLED"
    | "JAPANESE_WORKER_ENABLED"
  >,
): boolean {
  if (config.SENRYU_DETECTOR_MODE !== "go-worker") {
    return true;
  }
  // worker が無効なら、毎回 kuromoji で判定するか、判定しないかのどちらかになる
  if (!config.JAPANESE_WORKER_ENABLED) {
    return config.SENRYU_WORKER_FALLBACK_ENABLED;
  }
  return config.SENRYU_WORKER_FALLBACK_ON_NO_MATCH;
}

function padPos(
  pos: string,
  d1: string,
  d2: string,
  d3: string,
): [string, string, string, string] {
  return [pos || "*", d1 || "*", d2 || "*", d3 || "*"];
}

export function mapIpadicTokenToKuromoji(t: IpadicToken): KuromojiToken {
  const reading = t.reading && t.reading !== "*" ? t.reading : "";
  const pronunciation = t.pronunciation && t.pronunciation !== "*" ? t.pronunciation : "";
  return {
    surface: t.surface_form,
    pos: padPos(t.pos, t.pos_detail_1, t.pos_detail_2, t.pos_detail_3),
    cType: t.conjugated_type && t.conjugated_type !== "*" ? t.conjugated_type : "*",
    cForm: t.conjugated_form && t.conjugated_form !== "*" ? t.conjugated_form : "*",
    lemma: t.basic_form || "",
    reading,
    pronunciation,
    isKnown: t.word_type === "KNOWN",
  };
}

export async function fetchKuromojiTokens(text: string): Promise<KuromojiToken[]> {
  if (!tokenizer) {
    throw new Error("kuromoji tokenizer is not initialized");
  }
  const raw = tokenizer.tokenize(text);
  return raw.map(mapIpadicTokenToKuromoji);
}

export function resolveReading(token: KuromojiToken): string | null {
  const tryP = token.pronunciation.trim();
  if (tryP && /^[ァ-ヾ]+$/.test(tryP)) return tryP;
  const tryR = token.reading.trim();
  if (tryR && /^[ァ-ヾ]+$/.test(tryR)) return tryR;
  if (KATAKANA_ONLY_PATTERN.test(token.surface)) return token.surface;
  return null;
}

// 読みが取れないが、句読点・空白などで文が途切れているだけのトークン（5-7-5 カウントから除外）

export function isSkippableInterwordToken(token: KuromojiToken): boolean {
  if (resolveReading(token) !== null) return false;
  const [pos, d1] = token.pos;
  if (pos === "記号") return true;
  if (pos === "補助記号") return true;
  if (d1 === "空白") return true;
  if (d1 === "読点" || d1 === "句点") return true;
  return /^[\p{P}\p{Z}\p{Cf}]+$/u.test(token.surface);
}

export function isDigitOnlyToken(token: KuromojiToken): boolean {
  return /^[０-９0-9]+$/.test(token.surface);
}

export async function expandUnknownKatakanaTokens(
  tokens: KuromojiToken[],
  fetchFn: (text: string) => Promise<KuromojiToken[]>,
): Promise<KuromojiToken[]> {
  const out: KuromojiToken[] = [];
  for (const t of tokens) {
    if (
      !t.isKnown &&
      KATAKANA_ONLY_PATTERN.test(t.surface) &&
      t.surface.length >= 2
    ) {
      try {
        const sub = await fetchFn(t.surface);
        if (sub.length > 0 && sub.some((x) => x.isKnown)) {
          out.push(...sub);
          continue;
        }
      } catch {}
    }
    out.push(t);
  }
  return out;
}
