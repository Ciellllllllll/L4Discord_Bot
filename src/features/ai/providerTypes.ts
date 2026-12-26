export type AiProvider = "openai" | "deepseek" | "openrouter" | "gemini";

// 画面に表示する提供元の名前
export const AI_PROVIDER_LABELS: Record<AiProvider, string> = {
  openai: "OpenAI",
  deepseek: "DeepSeek",
  openrouter: "OpenRouter",
  gemini: "Gemini",
};

export type OpenAiModelPreference = "gpt56" | "gpt54_mini";

export type AiRoutePreference = {
  provider: AiProvider;
  openAiModel: OpenAiModelPreference;
};
