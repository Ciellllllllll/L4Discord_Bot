import type { AppConfig } from "../../core/config.js";
import { AiRequestError } from "./aiRequestError.js";
import type { ChatMessage } from "./chatTypes.js";
import { openAiCompatibleChat, type OpenAiCompatibleChatResult } from "./openAiCompatibleChat.js";

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/openai";
// 無料枠があり、翻訳などの軽い処理に向くモデル（https://ai.google.dev/gemini-api/docs/pricing）
export const GEMINI_CHAT_MODEL = "gemini-3.5-flash-lite";

export type GeminiRequestOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxTokens: number;
  thinking: boolean;
  sanitizeOutput?: boolean;
};

type GeminiConfig = Pick<
  AppConfig,
  "GEMINI_API_KEY" | "AI_REQUEST_TIMEOUT_MS" | "AI_MAX_RESPONSE_BYTES"
>;

// AI の通信: Gemini API へ依頼する。
// このモデルでは temperature が非推奨のため送らない。思考は完全には切れないので、OFF のときは最小にする。
export async function geminiChat(
  config: GeminiConfig,
  messages: ChatMessage[],
  options: GeminiRequestOptions,
): Promise<OpenAiCompatibleChatResult> {
  const apiKey = config.GEMINI_API_KEY.trim();
  if (!apiKey) {
    throw new AiRequestError("configuration", "GEMINI_API_KEY is not configured.");
  }
  return openAiCompatibleChat({
    providerName: "Gemini",
    apiBase: GEMINI_API_BASE,
    apiKey,
    body: {
      model: GEMINI_CHAT_MODEL,
      max_tokens: options.maxTokens,
      reasoning_effort: options.thinking ? "medium" : "minimal",
      messages,
    },
    timeoutMs: options.timeoutMs ?? config.AI_REQUEST_TIMEOUT_MS,
    maxResponseBytes: config.AI_MAX_RESPONSE_BYTES,
    signal: options.signal,
    sanitizeOutput: options.sanitizeOutput,
  });
}
