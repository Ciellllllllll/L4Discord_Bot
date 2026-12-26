import type { AppConfig } from "../../core/config.js";
import { AiRequestError } from "./aiRequestError.js";
import { SELECTED_PROVIDER_TASKS, TASK_MAX_OUTPUT, nextUtcMidnight } from "./aiRouterHelpers.js";
import type { AiAttemptOutcome, AiProviderModule, AiRouterChatOptions, AiTask } from "./aiRouterTypes.js";
import type { ChatMessage } from "./chatTypes.js";
import { GEMINI_CHAT_MODEL, geminiChat, type GeminiRequestOptions } from "./gemini.js";
import type { OpenAiCompatibleChatResult } from "./openAiCompatibleChat.js";

const HTTP_TOO_MANY_REQUESTS = 429;

export type GeminiChat = (
  messages: ChatMessage[],
  options: GeminiRequestOptions,
) => Promise<OpenAiCompatibleChatResult>;

export type GeminiProviderConfig = Pick<
  AppConfig,
  "GEMINI_API_KEY" | "AI_REQUEST_TIMEOUT_MS" | "AI_MAX_RESPONSE_BYTES"
>;

// AI の提供元: Gemini。無料枠の上限は Google 側が管理するため、Bot 側では予算を予約しない。
// 上限に達すると HTTP 429 が返り、DeepSeek へ切り替わる。
export class GeminiProvider implements AiProviderModule {
  private readonly send: GeminiChat;

  constructor(private readonly config: GeminiProviderConfig, send?: GeminiChat) {
    this.send = send ?? ((messages, options) => geminiChat(config, messages, options));
  }

  async getStatus(): ReturnType<AiProviderModule["getStatus"]> {
    if (!this.config.GEMINI_API_KEY.trim()) {
      return {
        effectiveProvider: "deepseek",
        fallbackReason: "gemini_unconfigured",
        resetAtUtc: nextUtcMidnight(),
      };
    }
    return {
      effectiveProvider: "gemini",
      effectiveModel: GEMINI_CHAT_MODEL,
      resetAtUtc: nextUtcMidnight(),
    };
  }

  async attempt(
    task: AiTask,
    messages: ChatMessage[],
    options: AiRouterChatOptions,
  ): Promise<AiAttemptOutcome> {
    // 無料枠の回数を使い切らないよう、/q・翻訳・要約・/ping だけに使う。
    if (!SELECTED_PROVIDER_TASKS.has(task)) {
      return { ok: false, reason: "task_policy_deepseek" };
    }
    if (!this.config.GEMINI_API_KEY.trim()) {
      return { ok: false, reason: "gemini_unconfigured" };
    }

    try {
      const result = await this.send(messages, {
        signal: options.signal,
        thinking: options.thinking,
        timeoutMs: options.timeoutMs,
        maxTokens: TASK_MAX_OUTPUT[task],
        sanitizeOutput: options.sanitizeOutput,
      });
      return { ok: true, result: { ...result, provider: "gemini" } };
    } catch (error) {
      if (!(error instanceof AiRequestError) || error.kind === "caller_abort") {
        throw error;
      }
      const isRateLimited = error.status === HTTP_TOO_MANY_REQUESTS;
      return { ok: false, reason: isRateLimited ? "gemini_rate_limited" : "gemini_failed" };
    }
  }
}
