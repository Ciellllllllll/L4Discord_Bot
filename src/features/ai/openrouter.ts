import type { AppConfig } from "../../core/config.js";
import { AiRequestError } from "./aiRequestError.js";
import type { ChatMessage } from "./chatTypes.js";
import { openAiCompatibleChat, type OpenAiCompatibleChatResult } from "./openAiCompatibleChat.js";

const DEFAULT_BASE = "https://openrouter.ai/api/v1";

export type OpenRouterRequestOptions = {
  signal?: AbortSignal;
  temperature?: number;
  timeoutMs?: number;
  maxTokens?: number;
  // 未指定ならモデル既定。true/false は OpenRouter 共通の reasoning.enabled に変換する。
  thinking?: boolean;
  // false のとき @everyone 等のサニタイズをしない（分類器など）
  sanitizeOutput?: boolean;
};

export type OpenRouterResult = OpenAiCompatibleChatResult;

type OpenRouterConfig = Pick<
  AppConfig,
  | "OPENROUTER_API_KEY"
  | "OPENROUTER_API_BASE"
  | "OPENROUTER_MODEL"
  | "AI_TEMPERATURE"
  | "AI_REQUEST_TIMEOUT_MS"
  | "AI_MAX_RESPONSE_BYTES"
>;

// OpenRouter（OpenAI 互換）chat completions。
// 使用モデルは OPENROUTER_MODEL（例: openai/gpt-4.1-mini）で指定する。
export async function openRouterChat(
  config: OpenRouterConfig,
  messages: ChatMessage[],
  options: OpenRouterRequestOptions = {},
): Promise<OpenRouterResult> {
  const apiKey = config.OPENROUTER_API_KEY.trim();
  if (!apiKey) {
    throw new AiRequestError(
      "configuration",
      "OPENROUTER_API_KEY is not set. Set it in .env to use OpenRouter.",
    );
  }

  return openAiCompatibleChat({
    providerName: "OpenRouter",
    apiBase: config.OPENROUTER_API_BASE || DEFAULT_BASE,
    apiKey,
    body: {
      model: config.OPENROUTER_MODEL,
      temperature: options.temperature ?? config.AI_TEMPERATURE,
      ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
      ...(options.thinking === undefined ? {} : { reasoning: { enabled: options.thinking } }),
      messages,
    },
    timeoutMs: options.timeoutMs ?? config.AI_REQUEST_TIMEOUT_MS,
    maxResponseBytes: config.AI_MAX_RESPONSE_BYTES,
    signal: options.signal,
    sanitizeOutput: options.sanitizeOutput,
  });
}
