import type { AiProvider, AiRoutePreference, OpenAiModelPreference } from "./providerTypes.js";
import type { ChatMessage } from "./chatTypes.js";

// AI ルータのタスク・フォールバック理由の型。
// aiProviderRouter.ts と aiRouterHelpers.ts の循環 import を避けるため、両方がここを参照する。

export type AiTask =
  | "answer"
  | "judge"
  | "prompt_optimizer"
  | "prompt_generator"
  | "senryu_review"
  | "pacchi_final_check"
  | "vx_translation"
  | "preview_translation"
  | "preview_summary"
  | "ping";

export type AiFallbackReason =
  | "manual_deepseek"
  | "task_policy_deepseek"
  | "openai_unconfigured"
  | "openrouter_unconfigured"
  | "openrouter_failed"
  | "openrouter_budget_threshold"
  | "gemini_unconfigured"
  | "gemini_rate_limited"
  | "gemini_failed"
  | "usage_unavailable"
  | "budget_threshold"
  | "openai_unauthorized"
  | "openai_model_unavailable"
  | "openai_408"
  | "openai_429"
  | "openai_server_error"
  | "openai_network"
  | "openai_timeout"
  | "openai_invalid_response"
  | "openai_model_fallback";

export type AiChatResult = {
  content: string;
  ms: number;
  model: string;
  provider: AiProvider;
  usageTotalTokens?: number;
  fallbackReason?: AiFallbackReason;
};

export type AiRouterStatus = {
  preferredProvider: AiProvider;
  preferredOpenAiModel: OpenAiModelPreference;
  effectiveProvider: AiProvider;
  effectiveModel?: string;
  fallbackReason?: AiFallbackReason;
  effectiveTokens?: number;
  resetAtUtc: string;
};

export type AiRouterChatOptions = {
  imageDataUrl?: string;
  signal?: AbortSignal;
  thinking: boolean;
  sanitizeOutput?: boolean;
  temperature?: number;
  timeoutMs?: number;
  maxRetries?: number;
};

// 提供元に依頼した結果。失敗したときは、代わりに DeepSeek を使う理由を返す。
export type AiAttemptOutcome =
  | { ok: true; result: AiChatResult }
  | { ok: false; reason: AiFallbackReason };

// AI の提供元1つ分の処理。
export type AiProviderModule = {
  getStatus(preference: AiRoutePreference): Promise<Omit<AiRouterStatus, "preferredProvider" | "preferredOpenAiModel">>;
  attempt(
    task: AiTask,
    messages: ChatMessage[],
    options: AiRouterChatOptions,
    preference: AiRoutePreference,
  ): Promise<AiAttemptOutcome>;
};
