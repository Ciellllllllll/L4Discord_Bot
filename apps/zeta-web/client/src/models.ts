export type ModelTier = "flash" | "pro" | "sniffy";

export interface ModelOption {
  key: ModelTier;
  label: string;
  provider: "deepseek" | "ollama";
}

export const DEFAULT_MODEL_OPTIONS: ModelOption[] = [
  { key: "flash", label: "Flash", provider: "deepseek" },
  { key: "pro", label: "Pro", provider: "deepseek" },
];

const MODEL_LABELS: Record<ModelTier, string> = {
  flash: "Flash",
  pro: "Pro",
  sniffy: "SniffyOtter 7B（ローカル）",
};

export function modelLabel(tier: ModelTier): string {
  return MODEL_LABELS[tier];
}
