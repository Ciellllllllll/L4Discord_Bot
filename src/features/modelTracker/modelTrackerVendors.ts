// AI モデル追跡で扱う会社（ベンダー）の一覧と、モデルの照合キー。

export const OTHER_VENDOR_ID = "other";

type KnownVendor = {
  id: string;
  label: string;
  // 情報源ごとに異なる会社の表記（OpenRouter の "x-ai"、models.dev の "xai" など）。
  aliases: readonly string[];
  // 通知カードの左の色帯の色。
  accentColor: number;
  // 会社の GitHub 公式アカウントの番号。そのアカウントのアイコン（各社のロゴ）を通知カードに出す。
  // 番号で指定するのは、アカウント名が変わっても同じ画像を指し続けるため。
  githubAccountId: number;
};

// 一覧に無い会社のカードの色（Discord の灰色）。
const OTHER_VENDOR_ACCENT_COLOR = 0x99aab5;

// ロールを設定できる会社。/model_tracker role の選択肢にもなる（Discord の上限は25個）。
export const KNOWN_VENDORS: readonly KnownVendor[] = [
  {
    id: "openai",
    label: "OpenAI",
    aliases: ["openai"],
    accentColor: 0x10a37f,
    githubAccountId: 14957082,
  },
  {
    id: "anthropic",
    label: "Anthropic",
    aliases: ["anthropic"],
    accentColor: 0xd97757,
    githubAccountId: 76263028,
  },
  {
    id: "google",
    label: "Google",
    aliases: ["google"],
    accentColor: 0xf4b400,
    githubAccountId: 161781182,
  },
  {
    id: "xai",
    label: "xAI",
    aliases: ["x-ai", "xai"],
    accentColor: 0xe5e5e5,
    githubAccountId: 130314967,
  },
  {
    id: "meta",
    label: "Meta",
    aliases: ["meta", "meta-llama"],
    accentColor: 0x0866ff,
    githubAccountId: 153379578,
  },
  {
    id: "mistral",
    label: "Mistral AI",
    aliases: ["mistral", "mistralai"],
    accentColor: 0xfa520f,
    githubAccountId: 132372032,
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    aliases: ["deepseek"],
    accentColor: 0x4d6bfe,
    githubAccountId: 148330874,
  },
  {
    id: "qwen",
    label: "Qwen",
    aliases: ["qwen"],
    accentColor: 0x615ced,
    githubAccountId: 141221163,
  },
  {
    id: "zai",
    label: "Z.ai",
    aliases: ["z-ai", "zai"],
    accentColor: 0x3859ff,
    githubAccountId: 223098841,
  },
  {
    id: "moonshotai",
    label: "Moonshot AI",
    aliases: ["moonshotai"],
    accentColor: 0x1783ff,
    githubAccountId: 129152888,
  },
  {
    id: "minimax",
    label: "MiniMax",
    aliases: ["minimax"],
    accentColor: 0xe73562,
    githubAccountId: 194880281,
  },
  {
    id: "cohere",
    label: "Cohere",
    aliases: ["cohere"],
    accentColor: 0x39594d,
    githubAccountId: 54850923,
  },
  {
    id: "nvidia",
    label: "NVIDIA",
    aliases: ["nvidia"],
    accentColor: 0x76b900,
    githubAccountId: 1728152,
  },
  {
    id: "amazon",
    label: "Amazon",
    aliases: ["amazon"],
    accentColor: 0xff9900,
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

/** 通知に表示する会社名。一覧に無い会社は、情報源の表記をそのまま使う。 */
export function vendorLabel(vendor: string): string {
  if (vendor === OTHER_VENDOR_ID) {
    return "その他";
  }
  return KNOWN_VENDORS.find((candidate) => candidate.id === vendor)?.label ?? vendor;
}

/** 通知カードの左の色帯の色。一覧に無い会社は灰色。 */
export function vendorAccentColor(vendor: string): number {
  const known = KNOWN_VENDORS.find((candidate) => candidate.id === vendor);
  return known?.accentColor ?? OTHER_VENDOR_ACCENT_COLOR;
}

/** 通知カードに出す会社のロゴの URL。一覧に無い会社は null（ロゴを出さない）。 */
export function vendorLogoUrl(vendor: string): string | null {
  const known = KNOWN_VENDORS.find((candidate) => candidate.id === vendor);
  if (!known) {
    return null;
  }
  return `https://avatars.githubusercontent.com/u/${known.githubAccountId}?s=256&v=4`;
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
