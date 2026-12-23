// AI モデル追跡で扱う会社（ベンダー）の一覧と、モデルの照合キー。

export const OTHER_VENDOR_ID = "other";

type KnownVendor = {
  id: string;
  label: string;
  // 情報源ごとに異なる会社の表記（OpenRouter の "x-ai"、models.dev の "xai" など）。
  aliases: readonly string[];
  // 会社の GitHub 公式アカウントの番号。そのアカウントのアイコン（各社のロゴ）を通知カードに出す。
  // 番号で指定するのは、アカウント名が変わっても同じ画像を指し続けるため。
  githubAccountId: number;
};

// ロールを設定できる会社。/model_tracker role の選択肢にもなる（Discord の上限は25個）。
export const KNOWN_VENDORS: readonly KnownVendor[] = [
  {
    id: "openai",
    label: "OpenAI",
    aliases: ["openai"],
    githubAccountId: 14957082,
  },
  {
    id: "anthropic",
    label: "Anthropic",
    aliases: ["anthropic"],
    githubAccountId: 76263028,
  },
  {
    id: "google",
    label: "Google",
    aliases: ["google"],
    githubAccountId: 161781182,
  },
  {
    id: "xai",
    label: "xAI",
    aliases: ["x-ai", "xai"],
    githubAccountId: 130314967,
  },
  {
    id: "meta",
    label: "Meta",
    aliases: ["meta", "meta-llama"],
    githubAccountId: 153379578,
  },
  {
    id: "mistral",
    label: "Mistral AI",
    aliases: ["mistral", "mistralai"],
    githubAccountId: 132372032,
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    aliases: ["deepseek"],
    githubAccountId: 148330874,
  },
  {
    id: "qwen",
    label: "Qwen",
    aliases: ["qwen"],
    githubAccountId: 141221163,
  },
  {
    id: "zai",
    label: "Z.ai",
    aliases: ["z-ai", "zai"],
    githubAccountId: 223098841,
  },
  {
    id: "moonshotai",
    label: "Moonshot AI",
    aliases: ["moonshotai"],
    githubAccountId: 129152888,
  },
  {
    id: "minimax",
    label: "MiniMax",
    aliases: ["minimax"],
    githubAccountId: 194880281,
  },
  {
    id: "cohere",
    label: "Cohere",
    aliases: ["cohere"],
    githubAccountId: 54850923,
  },
  {
    id: "nvidia",
    label: "NVIDIA",
    aliases: ["nvidia"],
    githubAccountId: 1728152,
  },
  {
    id: "amazon",
    label: "Amazon",
    aliases: ["amazon"],
    githubAccountId: 2232217,
  },
];

/** /model_tracker role で選べる会社。一覧に無い会社は「その他」で設定する。 */
export function modelTrackerVendorChoices(): { name: string; value: string }[] {
  return [
    ...KNOWN_VENDORS.map((vendor) => ({ name: vendor.label, value: vendor.id })),
    { name: "その他", value: OTHER_VENDOR_ID },
  ];
}

/** 情報源の会社表記を、一覧の会社 ID にそろえる。一覧に無い会社は null。 */
export function findKnownVendorId(alias: string): string | null {
  const normalized = alias.trim().toLowerCase();
  const vendor = KNOWN_VENDORS.find((candidate) => candidate.aliases.includes(normalized));
  return vendor?.id ?? null;
}

// 会社名の項目が無い情報源で、モデル名の先頭から会社を見分けるための規則。
const VENDOR_PATTERNS: readonly { vendor: string; pattern: RegExp }[] = [
  {
    vendor: "google",
    pattern: /^(gemini|gemma|imagen|veo|lyria|genie|deep-research|learnlm|antigravity)/,
  },
  { vendor: "anthropic", pattern: /^claude/ },
  { vendor: "openai", pattern: /^gpt/ },
  { vendor: "xai", pattern: /^grok/ },
  { vendor: "meta", pattern: /^(llama|muse)/ },
  { vendor: "mistral", pattern: /^(mistral|mixtral|ministral|magistral|codestral|devstral)/ },
  { vendor: "deepseek", pattern: /^deepseek/ },
  { vendor: "qwen", pattern: /^qwen/ },
  { vendor: "zai", pattern: /^glm/ },
  { vendor: "moonshotai", pattern: /^kimi/ },
  { vendor: "minimax", pattern: /^minimax/ },
  { vendor: "cohere", pattern: /^command/ },
  { vendor: "nvidia", pattern: /^nemotron/ },
  { vendor: "amazon", pattern: /^(nova|ergo)-/ },
];

/** モデル名の先頭から会社を見分ける。見分けられなければ null。 */
export function guessVendorId(modelId: string): string | null {
  const normalized = modelId.toLowerCase();
  return VENDOR_PATTERNS.find(({ pattern }) => pattern.test(normalized))?.vendor ?? null;
}

/** 通知に表示する会社名。一覧に無い会社は、情報源の表記をそのまま使う。 */
export function vendorLabel(vendor: string): string {
  if (vendor === OTHER_VENDOR_ID) {
    return "その他";
  }
  return KNOWN_VENDORS.find((candidate) => candidate.id === vendor)?.label ?? vendor;
}

/** 通知カードに出す会社のロゴの URL。一覧に無い会社は null（ロゴを出さない）。 */
export function vendorLogoUrl(vendor: string): string | null {
  const known = KNOWN_VENDORS.find((candidate) => candidate.id === vendor);
  if (!known) {
    return null;
  }
  return `https://avatars.githubusercontent.com/u/${known.githubAccountId}?s=256&v=4`;
}

/**
 * 情報源がリンクを持たないモデルの、リンク先のページ。
 * 公式のモデル別ページがある会社はそこへ、無い会社は公式のモデル一覧へつなぐ。
 * それ以外は models.dev へつなぐ（未掲載のモデルでも、エラーにならずトップページが開く）。
 */
export function modelPageUrl(vendor: string, modelId: string): string {
  switch (vendor) {
    case "openai": {
      // "gpt-5.4-2026-03-05" のような日付付きの版は個別のページが無いので、本体のページにする
      const baseId = modelId.replace(/-\d{4}-\d{2}-\d{2}$/, "");
      return `https://developers.openai.com/api/docs/models/${encodeURIComponent(baseId)}`;
    }
    case "google":
      return `https://ai.google.dev/gemini-api/docs/models/${encodeURIComponent(modelId)}`;
    case "anthropic":
      return "https://platform.claude.com/docs/en/about-claude/models/overview";
    case "deepseek":
      return "https://api-docs.deepseek.com/quick_start/pricing";
    default:
      return `https://models.dev/models/${vendor}/${encodeURIComponent(modelId)}`;
  }
}

/** 会社ごとのロール設定を引くときの会社 ID。一覧に無い会社は「その他」にまとめる。 */
export function roleVendorId(vendor: string): string {
  const isKnown = KNOWN_VENDORS.some((candidate) => candidate.id === vendor);
  return isKnown ? vendor : OTHER_VENDOR_ID;
}

/**
 * 情報源をまたいで同じモデルを見分けるキー。
 * OpenRouter は "claude-opus-5.6"、models.dev は "claude-opus-5-6" と書くため、"." を "-" にそろえる。
 */
export function modelKey(vendor: string, modelId: string): string {
  return `${vendor}:${modelId.trim().toLowerCase().replaceAll(".", "-")}`;
}
