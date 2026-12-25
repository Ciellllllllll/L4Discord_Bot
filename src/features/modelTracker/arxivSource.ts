import { fetchSourceText } from "./fetchSourceJson.js";
import { PRODUCT_NAMES } from "./inferenceCodeSource.js";
import { toModelSlug } from "./modelIdText.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { guessVendorId, OTHER_VENDOR_ID } from "./modelTrackerVendors.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
// 論文の題名を調べるモデルの系列。minimax は数学の用語でもあるため、題名に版番号があるものだけが残る。
const PAPER_FAMILIES = [
  "qwen",
  "deepseek",
  "kimi",
  "glm",
  "minimax",
  "nemotron",
  "gemini",
  "gemma",
  "mistral",
  "llama",
  "gpt",
  "claude",
  "grok",
];
// 題名で、系列名と版番号のほかに入っていても、モデル名の一部とみなす語（製品名、用途など）。
// それ以外の語が入るもの（"GPT-5 Under Scrutiny"、"MiniMax Sparse Attention 2"）は、
// モデル名ではなく、普通の題名や手法の名前。
const MODEL_NAME_WORDS = [
  ...PRODUCT_NAMES,
  "coder",
  "code",
  "math",
  "embedding",
  "reranker",
  "guard",
  "vision",
  "vl",
  "audio",
  "speech",
  "asr",
  "tts",
  "ocr",
  "image",
  "video",
  "music",
  "voice",
  "text",
  "captioner",
  "prover",
  "robotics",
  "base",
  "instruct",
  "thinking",
  "preview",
  "exp",
  "oss",
  "mini",
  "next",
];
const FAMILY_PREFIX_PATTERN = new RegExp(`^(?:${PAPER_FAMILIES.join("|")})`, "i");
// 版番号（"3.5"、"M4"、"4o"）とサイズ（"120B"、"A12B"）。
const NUMBER_PART = "[a-z]?\\d+(?:\\.\\d+)*[a-z]?";
// モデル名を区切った1つの部分。"Qwen3Guard" や "DeepSeek-VL2" のように、語と番号がつながることもある。
const MODEL_NAME_PART_PATTERN = new RegExp(
  `^(?:${NUMBER_PART})?(?:${MODEL_NAME_WORDS.join("|")})?\\d*$`,
  "i",
);
const PAPER_CATEGORIES = ["cs.CL", "cs.CV", "cs.LG", "cs.AI", "cs.SD", "eess.AS"];
const RECENT_PAPER_LIMIT = 100;

/**
 * 題名の先頭から切り出した語の並び（"Nemotron 3.5 Super 120B"）が、版番号のあるモデル名か。
 * 系列名を除いた残りの全部分が、番号かモデル名の語であるときだけ、モデル名とみなす。
 * "GPT4Point" や "LLaMA2Vec" のような、モデルを使った手法の名前は、番号の後ろの語で外れる。
 */
function isVersionedModelName(name: string): boolean {
  const parts = name.replace(FAMILY_PREFIX_PATTERN, "").split(/[\s_-]+/);
  // 小文字で始まる語が続くもの（"MiniMax-H3 on Ascend NPUs"）は、モデル名ではなく文章
  return /\d/.test(name)
    && !/ [a-z]/.test(name)
    && parts.every((part) => MODEL_NAME_PART_PATTERN.test(part));
}

/**
 * arXiv の検索結果から、題名の主役がモデルである論文（"MiniMax-M4: Scaling ..."、
 * "Qwen-Audio-3.1-ASR Technical Report"）のモデル名を取り出す。
 * モデルを使っただけの論文（"Capabilities of Gemini 4 in Medicine"）は、名前で始まらないので外れる。
 */
export function parseArxivModels(xml: string): TrackedModel[] {
  // 候補が無いのは普通のことだが、論文が1件も無いのは取得の失敗（arXiv は空の feed を返すことがある）。
  // 正常として記録すると、次の取得で全モデルが新着扱いになる
  const paperEntries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)];
  if (paperEntries.length === 0) {
    throw new Error("arXiv response has no entries");
  }

  const titlePattern = new RegExp(
    [
      `^((?:${PAPER_FAMILIES.join("|")})[\\w.-]*(?: [A-Z0-9][\\w.-]*){0,3}?)`,
      "(?::| Technical Report|$)",
    ].join(""),
    "i",
  );
  const entries: SourceModelEntry[] = [];
  for (const [, entry] of paperEntries) {
    const title = entry!.match(/<title>([\s\S]*?)<\/title>/)?.[1]?.replace(/\s+/g, " ").trim();
    const name = title?.match(titlePattern)?.[1];
    if (!name || !isVersionedModelName(name)) {
      continue;
    }
    const modelId = toModelSlug(name);
    const url = entry!.match(/<id>http:\/\/(arxiv\.org\/abs\/[^<]+)<\/id>/)?.[1];
    const vendor = guessVendorId(modelId) ?? OTHER_VENDOR_ID;
    entries.push({
      vendor,
      modelId,
      name: null,
      url: url ? `https://${url}` : null,
      decisionContext: title,
    });
  }
  return entries.length === 0 ? [] : toTrackedModels("arXiv", entries);
}

export const arxivSource: ModelTrackerSource = {
  id: "arxiv-model-papers",
  label: "arXiv",
  badge: "論文",
  isInfrequent: true,
  async fetchModels(signal) {
    const titles = PAPER_FAMILIES.map((family) => `ti:${family}`).join(" OR ");
    const categories = PAPER_CATEGORIES.map((category) => `cat:${category}`).join(" OR ");
    const url = new URL("https://export.arxiv.org/api/query");
    url.searchParams.set("search_query", `(${titles}) AND (${categories})`);
    url.searchParams.set("sortBy", "submittedDate");
    url.searchParams.set("sortOrder", "descending");
    url.searchParams.set("max_results", String(RECENT_PAPER_LIMIT));
    const options = { maxResponseBytes: MAX_RESPONSE_BYTES };
    return parseArxivModels(await fetchSourceText(url.href, options, signal));
  },
};
