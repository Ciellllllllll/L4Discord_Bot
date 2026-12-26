import type { AppConfig } from "../../core/config.js";
import type { AiProviderBudgetRepository } from "./aiProviderRepository.js";
import { AiRequestError } from "./aiRequestError.js";
import {
  SELECTED_PROVIDER_TASKS,
  TASK_MAX_OUTPUT,
  currentUtcDate,
  nextUtcMidnight,
  reservationEstimate,
  settleFailedReservation,
} from "./aiRouterHelpers.js";
import type { AiAttemptOutcome, AiProviderModule, AiRouterChatOptions, AiTask } from "./aiRouterTypes.js";
import type { ChatMessage } from "./chatTypes.js";
import { openRouterChat, type OpenRouterRequestOptions, type OpenRouterResult } from "./openrouter.js";

export type OpenRouterChat = (messages: ChatMessage[], options: OpenRouterRequestOptions) => Promise<OpenRouterResult>;

export type OpenRouterProviderConfig = Pick<AppConfig,
  | "OPENROUTER_API_KEY"
  | "OPENROUTER_API_BASE"
  | "OPENROUTER_MODEL"
  | "OPENROUTER_DAILY_TOKEN_LIMIT"
>;

// AI の提供元: OpenRouter。1日の利用量を予約してから依頼する。
export class OpenRouterProvider implements AiProviderModule {
  private readonly send: OpenRouterChat;

  constructor(
    private readonly config: OpenRouterProviderConfig,
    private readonly budget: AiProviderBudgetRepository,
    private readonly reservationId: () => string,
    send?: OpenRouterChat,
  ) {
    this.send = send ?? ((messages, options) => openRouterChat(config as AppConfig, messages, options));
  }

  async getStatus(): ReturnType<AiProviderModule["getStatus"]> {
    if (!this.config.OPENROUTER_API_KEY.trim()) {
      return {
        effectiveProvider: "deepseek",
        fallbackReason: "openrouter_unconfigured",
        resetAtUtc: nextUtcMidnight(),
      };
    }
    let budgetAllowed: boolean;
    let effectiveTokens: number | undefined;
    try {
      const reservationId = this.reservationId();
      const result = await this.budget.tryReserve({
        reservationId,
        provider: "openrouter",
        usageDate: currentUtcDate(),
        reservedTokens: 0,
        threshold: this.config.OPENROUTER_DAILY_TOKEN_LIMIT,
        snapshot: { orgTargetTokens: 0, botReportedTokens: 0 },
      });
      budgetAllowed = result.allowed;
      effectiveTokens = result.effectiveTokens;
      if (result.allowed) await this.budget.release(reservationId);
    } catch {
      return {
        effectiveProvider: "deepseek",
        fallbackReason: "usage_unavailable",
        resetAtUtc: nextUtcMidnight(),
      };
    }
    return {
      effectiveProvider: budgetAllowed ? "openrouter" : "deepseek",
      ...(budgetAllowed
        ? { effectiveModel: this.config.OPENROUTER_MODEL }
        : { fallbackReason: "openrouter_budget_threshold" as const }),
      effectiveTokens,
      resetAtUtc: nextUtcMidnight(),
    };
  }

  async attempt(task: AiTask, messages: ChatMessage[], options: AiRouterChatOptions): Promise<AiAttemptOutcome> {
    // OpenRouter は /q・翻訳・要約・/ping に使い、それ以外のタスクは DeepSeek に固定する。
    if (!SELECTED_PROVIDER_TASKS.has(task)) {
      return { ok: false, reason: "task_policy_deepseek" };
    }
    if (!this.config.OPENROUTER_API_KEY.trim()) {
      // /q 以外は、設定漏れでも止めずに DeepSeek へ任せる（/ping は理由を表示する）。
      if (task !== "answer") {
        return { ok: false, reason: "openrouter_unconfigured" };
      }
      throw new AiRequestError(
        "configuration",
        "OPENROUTER_API_KEY is not configured. Set it in .env or switch the provider with /switch.",
      );
    }

    const maxOutputTokens = TASK_MAX_OUTPUT[task];
    const reservationId = this.reservationId();
    const reservedTokens = reservationEstimate(messages, maxOutputTokens);
    const reservation = await this.budget.tryReserve({
      reservationId,
      provider: "openrouter",
      usageDate: currentUtcDate(),
      reservedTokens,
      threshold: this.config.OPENROUTER_DAILY_TOKEN_LIMIT,
      snapshot: { orgTargetTokens: 0, botReportedTokens: 0 },
    });
    if (!reservation.allowed) return { ok: false, reason: "openrouter_budget_threshold" };

    let result: OpenRouterResult;
    try {
      result = await this.send(messages, {
        signal: options.signal,
        thinking: options.thinking,
        temperature: options.temperature,
        timeoutMs: options.timeoutMs,
        maxTokens: maxOutputTokens,
        sanitizeOutput: options.sanitizeOutput,
      });
    } catch (error) {
      const typed = error instanceof AiRequestError
        ? error
        : new AiRequestError("invalid_response", "OpenRouter adapter returned an unexpected error.", { cause: error });
      await settleFailedReservation(this.budget, reservationId, typed);
      if (typed.kind === "caller_abort" || typed.kind === "configuration") throw typed;
      return { ok: false, reason: "openrouter_failed" };
    }

    // usage が返らない場合は予約見積もりを実使用として確定し、上限超過を防ぐ。
    await this.budget.settle(reservationId, result.usageTotalTokens ?? reservedTokens);
    return {
      ok: true,
      result: {
        ...result,
        provider: "openrouter",
        usageTotalTokens: result.usageTotalTokens ?? reservedTokens,
      },
    };
  }
}
