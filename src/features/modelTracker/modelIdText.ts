// 発表前モデルの検知で使う、ソースコードや公開ページの文章からモデル ID を読み取る処理。

// 各社のモデル ID の先頭。ソースコードの中の、モデルと関係のない文字列を拾わないために使う。
const MODEL_ID_PREFIX = [
  "gpt",
  "sora",
  "claude",
  "gemini",
  "gemma",
  "imagen",
  "veo",
  "lyria",
  "genie",
  "grok",
  "llama",
  "muse",
  "(?:mis|minis|magis|codes|devs|mix|vox|pix)tral",
  "deepseek",
  "qwen",
  "glm",
  "kimi",
  "minimax",
  "command",
  "nemotron",
  "nova",
  "ergo",
].join("|");

// 引用符で囲まれたモデル ID。次の書き方も、モデル名の部分だけを読む。
// - 配信元が前に付く: "anthropic/claude-opus-5.6"、"us.anthropic.claude-opus-5-6-v1:0"
// - 指定が後ろに付く: "claude-opus-5-6[1m]"、"claude-opus-5-6@20261201"
// - HTML に埋め込まれた JSON: \"gpt-5-5-pro\"
const QUOTED_MODEL_ID_PATTERN = new RegExp(
  [
    "[\"'`](?:[a-z0-9_-]+[./])*",
    `((?:${MODEL_ID_PREFIX})[a-z0-9]*(?:[.-][a-z0-9]+)*)`,
    "([:@[][^\"'`\\\\\\s]*)?\\\\?[\"'`]",
  ].join(""),
  "gi",
);
// 発売日や "latest" が付いた版と、料金違いの版（"-batch"、"-free"）。モデル自体は同じなので外す。
// "claude-opus-4-5-20251101-batch" のように続けて付くこともあるため、まとめて外す。
const VERSION_SUFFIX_PATTERN = /(?:-(?:\d{8}|\d{4}-\d{2}-\d{2}|latest|batch|free))+$/;
// Bedrock のモデル ID（"amazon.nova-2-lite-v1:0"、"claude-opus-4-5-20251101-v1:0"）に付く版。
const BEDROCK_VERSION_SUFFIX_PATTERN = /-v\d+$/;
// "claude-" で始まるが、モデルではない製品・機能の名前（"claude-code-20250219" など）。
const CLAUDE_PRODUCT_PATTERN = /^claude-(code|desktop|agent|cli|plugin|team|in|for|api|sdk|test)\b/;
// 版や製品を決めていない仮の名前（"gpt-5.x"）と、モデルの分類の名前（"gpt-5.4-class"、"claude-3-family"）。
const PLACEHOLDER_ID_PATTERN = /[.-](x|class|family)$/i;
const FILE_NAME_PATTERN = /\.(js|ts|tsx|py|rs|go|md|mdx|json|ya?ml|txt|html|png|svg|com|ai)$/;

/**
 * ソースコードの文字列（引用符で囲まれた部分）から、モデル ID を重複なしで取り出す。
 * 版番号の無い名前は、機能名やパッケージ名と見分けられないため読まない。
 */
export function extractQuotedModelIds(text: string): string[] {
  const modelIds = new Set<string>();
  for (const match of text.matchAll(QUOTED_MODEL_ID_PATTERN)) {
    const rawId = match[1]!.toLowerCase();
    const suffix = match[2] ?? "";
    // ":0" などの Bedrock 版指定が付くときだけ "-v1" を外し、"embed-v4" のような正式名は残す
    const withoutBedrockVersion = suffix.startsWith(":")
      ? rawId.replace(BEDROCK_VERSION_SUFFIX_PATTERN, "")
      : rawId;
    const modelId = withoutBedrockVersion.replace(VERSION_SUFFIX_PATTERN, "");
    if (
      !/\d/.test(modelId)
      || CLAUDE_PRODUCT_PATTERN.test(modelId)
      || isPlaceholderModelId(modelId)
      || FILE_NAME_PATTERN.test(modelId)
    ) {
      continue;
    }
    modelIds.add(modelId);
  }
  return [...modelIds];
}

/** 特定のモデルではない、仮の名前や分類の名前か。 */
export function isPlaceholderModelId(modelId: string): boolean {
  // Z.ai には "glm-4.5-x" のように "-x" で終わる実在のモデルがある
  if (/^glm-.*-x$/i.test(modelId)) {
    return false;
  }
  return PLACEHOLDER_ID_PATTERN.test(modelId);
}

/**
 * "NVIDIA-Nemotron-3.5-Super" の先頭の会社名を外す。
 * 会社名を付けるのは Hugging Face と一部の配信サービスだけで、ほかの情報源は "nemotron-3.5-super" と書く。
 */
export function removeNemotronVendorPrefix(modelId: string): string {
  return modelId.replace(/^nvidia-(?=nemotron)/i, "");
}

/**
 * 表示名を ID の形にそろえる（"Claude Opus 5.6 (high reasoning)" → "claude-opus-5.6"）。
 * Qwen だけは、公式の ID で名前と版番号の間に "-" が入らない（"Qwen 4 Max" → "qwen4-max"）。
 */
export function toModelSlug(displayName: string): string {
  return displayName
    .replace(/\([^)]*\)/g, "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/^qwen-(?=\d)/, "qwen");
}

/** 比較用に記号を除いて小文字の英数字だけにそろえる（"Step-5" → "step5"）。 */
export function normalizePlainModelId(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * コードネーム照合用に名前を整える。
 * 区切り付きのサイズ表記（"-26B"、"-8b"）は世代番号と取り違えないよう先に外し、
 * 数字の間の小数点（"5.1"）と単語の区切り（"-"）は別版・桁続きを見分けるために残す。
 */
export function normalizeCodenameTarget(name: string): string {
  return name
    .toLowerCase()
    .replace(/(?:^|[\s_-])\d+(?:\.\d+)?[bm](?=$|[\s_-])/g, "")
    .replace(/(?<=\d)\.(?=\d)/g, "\0")
    .replace(/[\s_-]+/g, "-")
    .replace(/[^a-z0-9\0-]/g, "")
    .replaceAll("\0", ".");
}

/**
 * 記号を除いたコードネーム（"step5" など）が、正規化済みの公開モデル名（"." と "-" を保持）と一致するか。
 * 数字を含む名前は前方一致も認めるが、元の名前で数字が続く場合（"Step-10" に対する "step1"）や、
 * 直後が ".1"〜".9"（別の小数版）の場合は別モデルとして除外する。
 */
export function matchesNormalizedCodename(
  normalizedCodename: string,
  target: string,
  plainTarget = target.replace(/[.-]/g, ""),
): boolean {
  if (plainTarget === normalizedCodename) {
    return true;
  }
  if (!/\d/.test(normalizedCodename) || !plainTarget.startsWith(normalizedCodename)) {
    return false;
  }

  // target の先頭から normalizedCodename の文字数ぶん進んだ直後の文字を調べる
  let matched = 0;
  let index = 0;
  while (index < target.length && matched < normalizedCodename.length) {
    const ch = target[index]!;
    if (ch !== "." && ch !== "-") {
      matched += 1;
    }
    index += 1;
  }
  const nextChar = target[index];
  if (/\d$/.test(normalizedCodename) && nextChar !== undefined) {
    if (/\d/.test(nextChar)) {
      return false;
    }
    if (nextChar === ".") {
      const decimalDigit = target[index + 1];
      if (decimalDigit && decimalDigit !== "0") {
        return false;
      }
    }
  }
  return true;
}
