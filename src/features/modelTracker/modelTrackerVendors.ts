// AI モデル追跡で扱う会社（ベンダー）の一覧と、モデルの照合キー。

export const OTHER_VENDOR_ID = "other";

type KnownVendor = {
  id: string;
  label: string;
  // 情報源ごとに異なる会社の表記（OpenRouter の "x-ai"、models.dev の "xai" など）。
  aliases: readonly string[];
};

// ロールを設定できる会社。/model_tracker role の選択肢にもなる（Discord の上限は25個）。
export const KNOWN_VENDORS: readonly KnownVendor[] = [
  { id: "openai", label: "OpenAI", aliases: ["openai"] },
  { id: "anthropic", label: "Anthropic", aliases: ["anthropic"] },
  { id: "google", label: "Google", aliases: ["google"] },
  { id: "xai", label: "xAI", aliases: ["x-ai", "xai"] },
  { id: "meta", label: "Meta", aliases: ["meta", "meta-llama"] },
  { id: "mistral", label: "Mistral AI", aliases: ["mistral", "mistralai"] },
  { id: "deepseek", label: "DeepSeek", aliases: ["deepseek"] },
  { id: "qwen", label: "Qwen", aliases: ["qwen"] },
  { id: "zai", label: "Z.ai", aliases: ["z-ai", "zai"] },
  { id: "moonshotai", label: "Moonshot AI", aliases: ["moonshotai"] },
  { id: "minimax", label: "MiniMax", aliases: ["minimax"] },
  { id: "cohere", label: "Cohere", aliases: ["cohere"] },
  { id: "nvidia", label: "NVIDIA", aliases: ["nvidia"] },
  { id: "amazon", label: "Amazon", aliases: ["amazon"] },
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
