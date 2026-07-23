import { createRequire } from "node:module";
import path from "node:path";
import kuromoji, { type IpadicFeatures, type Tokenizer } from "kuromoji";

const require = createRequire(import.meta.url);
const kuromojiEntry = require.resolve("kuromoji");
const dictionaryPath = path.resolve(path.dirname(kuromojiEntry), "..", "dict");

const tokenizer = await new Promise<Tokenizer<IpadicFeatures>>((resolve, reject) => {
  kuromoji.builder({ dicPath: dictionaryPath }).build((error, value) => {
    if (error) {
      reject(error);
      return;
    }
    resolve(value);
  });
});

function isLatinProperNoun(token: IpadicFeatures): boolean {
  return token.pos === "名詞"
    && /^[A-Za-z][A-Za-z'’-]*$/u.test(token.surface_form)
    && /[A-Z]/u.test(token.surface_form);
}

function isNameCandidate(token: IpadicFeatures): boolean {
  const personName = token.pos_detail_1 === "固有名詞" && token.pos_detail_2 === "人名";
  return personName || isLatinProperNoun(token);
}

const KNOWN_REAL_PERSON_FORMS = new Set([
  "菅義偉",
  "阿部寛",
  "山田太郎",
  "きゃりーぱみゅぱみゅ",
  "ひろゆき",
  "粗品",
  "taylor swift",
  "beyonce",
  "hikakin",
  "gackt",
]);

const resultCache = new Map<string, boolean>();
const MAX_CACHE_ENTRIES = 2_048;

export function containsUnsafeEntityReference(content: string): boolean {
  const normalized = content.normalize("NFKC");
  const cached = resultCache.get(normalized);
  if (cached !== undefined) return cached;
  const segments = normalized
    .split(/[\s、。,.!?！？・:：;；「」『』（）()[\]{}]+/u)
    .filter((segment) => segment.length > 0);
  const tokens = [
    ...tokenizer.tokenize(normalized),
    ...segments.flatMap((segment) => tokenizer.tokenize(segment)),
  ];
  const normalizedLower = normalized.toLocaleLowerCase();
  const result = [...KNOWN_REAL_PERSON_FORMS].some((form) => normalizedLower.includes(form))
    || tokens.some(isNameCandidate);
  resultCache.set(normalized, result);
  if (resultCache.size > MAX_CACHE_ENTRIES) {
    resultCache.delete(resultCache.keys().next().value as string);
  }
  return result;
}
