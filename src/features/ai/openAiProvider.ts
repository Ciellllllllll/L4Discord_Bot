import type { AppConfig } from "../../core/config.js";
import type { AiProviderBudgetRepository } from "./aiProviderRepository.js";
import { AiRequestError } from "./aiRequestError.js";
import {
  TASK_MAX_OUTPUT,
  fallbackForOpenAiError,
  nextUtcMidnight,
  reservationEstimate,
  settleFailedReservation,
  shouldTryMiniAfterTerra,
} from "./aiRouterHelpers.js";
import type { AiAttemptOutcome, AiProviderModule, AiRouterChatOptions, AiTask } from "./aiRouterTypes.js";
import type { ChatMessage } from "./chatTypes.js";
import { openAiResponsesChat, type OpenAiResponsesOptions, type OpenAiResponsesResult } from "./openaiResponses.js";
import { OpenAiUsageClient, type OpenAiUsageSnapshot } from "./openaiUsage.js";
import type { AiRoutePreference, OpenAiModelPreference } from "./providerTypes.js";

export type OpenAiChat = (
  messages: ChatMessage[],
  options: OpenAiResponsesOptions,
  model: string,
) => Promise<OpenAiResponsesResult>;

export type UsageReader = { getTodaySnapshot(): Promise<OpenAiUsageSnapshot> };

export type OpenAiProviderConfig = Pick<AppConfig,
  | "OPENAI_API_KEY"
  | "OPENAI_ADMIN_KEY"
  | "OPENAI_PROJECT_ID"
  | "OPENAI_API_BASE"
  | "OPENAI_MODEL_GPT56"
  | "OPENAI_MODEL_GPT54_MINI"
  | "OPENAI_REASONING_EFFORT"
  | "OPENAI_FALLBACK_THRESHOLD"
  | "OPENAI_USAGE_CACHE_MS"
  | "OPENAI_MAX_COMPLETION_TOKENS"
  | "AI_REQUEST_TIMEOUT_MS"
  | "AI_MAX_RESPONSE_BYTES"
>;

// AI の提供元: OpenAI。当日の利用量を確認し、予算を予約してから依頼する。
export class OpenAiProvider implements AiProviderModule {
  private readonly usageClient: UsageReader;
  private readonly send: OpenAiChat;

  constructor(
    private readonly config: OpenAiProviderConfig,
    private readonly budget: AiProviderBudgetRepository,
    private readonly reservationId: () => string,
    deps: { usageClient?: UsageReader; openAiChat?: OpenAiChat },
  ) {
    this.usageClient = deps.usageClient ?? new OpenAiUsageClient({
      adminKey: config.OPENAI_ADMIN_KEY,
      apiBase: config.OPENAI_API_BASE,
      projectId: config.OPENAI_PROJECT_ID,
      cacheMs: config.OPENAI_USAGE_CACHE_MS,
      timeoutMs: config.AI_REQUEST_TIMEOUT_MS,
      maxResponseBytes: config.AI_MAX_RESPONSE_BYTES,
    });
    this.send = deps.openAiChat ?? ((messages, options, model) => openAiResponsesChat({
      apiKey: config.OPENAI_API_KEY,
      apiBase: config.OPENAI_API_BASE,
      model,
      reasoningEffort: config.OPENAI_REASONING_EFFORT,
      timeoutMs: config.AI_REQUEST_TIMEOUT_MS,
      maxResponseBytes: config.AI_MAX_RESPONSE_BYTES,
    }, messages, options));
  }

  async getStatus(preference: AiRoutePreference): ReturnType<AiProviderModule["getStatus"]> {
    if (!this.config.OPENAI_API_KEY.trim()) {
      return {
        effectiveProvider: "deepseek",
        fallbackReason: "openai_unconfigured",
        resetAtUtc: nextUtcMidnight(),
      };
    }
    let snapshot: OpenAiUsageSnapshot;
    try {
      snapshot = await this.usageClient.getTodaySnapshot();
    } catch {
      return {
        effectiveProvider: "deepseek",
        fallbackReason: "usage_unavailable",
        resetAtUtc: nextUtcMidnight(),
      };
    }
    const reservationId = this.reservationId();
    const result = await this.budget.tryReserve({
      reservationId,
      provider: "openai",
      usageDate: snapshot.usageDate,
      reservedTokens: 0,
      threshold: this.config.OPENAI_FALLBACK_THRESHOLD,
      snapshot: { orgTargetTokens: snapshot.organizationTokens, botReportedTokens: snapshot.botProjectTokens },
    });
    if (result.allowed) await this.budget.release(reservationId);
    return {
      effectiveProvider: result.allowed ? "openai" : "deepseek",
      ...(result.allowed ? { effectiveModel: this.modelFor(preference.openAiModel) } : {}),
      ...(result.allowed ? {} : { fallbackReason: "budget_threshold" as const }),
      effectiveTokens: result.effectiveTokens,
      resetAtUtc: nextUtcMidnight(snapshot.usageDate),
    };
  }

  async attempt(
    task: AiTask,
    messages: ChatMessage[],
    options: AiRouterChatOptions,
    preference: AiRoutePreference,
  ): Promise<AiAttemptOutcome> {
    if (!this.config.OPENAI_API_KEY.trim()) {
      return { ok: false, reason: "openai_unconfigured" };
    }
    let snapshot: OpenAiUsageSnapshot;
    try {
      snapshot = await this.usageClient.getTodaySnapshot();
    } catch {
      return { ok: false, reason: "usage_unavailable" };
    }

    // 選ばれたモデルを試し、使えないモデルだったときだけ mini を試す。
    const maxOutputTokens = task === "answer"
      ? this.config.OPENAI_MAX_COMPLETION_TOKENS
      : TASK_MAX_OUTPUT[task];
    const primaryModel = this.modelFor(preference.openAiModel);
    const primary = await this.attemptModel(messages, options, maxOutputTokens, snapshot, primaryModel);
    if (primary.ok || preference.openAiModel !== "gpt56" || !shouldTryMiniAfterTerra(primary.reason)) {
      return primary;
    }
    const miniModel = this.config.OPENAI_MODEL_GPT54_MINI;
    const mini = await this.attemptModel(messages, options, maxOutputTokens, snapshot, miniModel);
    return mini.ok ? { ok: true, result: { ...mini.result, fallbackReason: "openai_model_fallback" } } : mini;
  }

  private modelFor(preference: OpenAiModelPreference): string {
    return preference === "gpt56"
      ? this.config.OPENAI_MODEL_GPT56
      : this.config.OPENAI_MODEL_GPT54_MINI;
  }

  // 予算を予約して1つのモデルへ依頼し、結果に応じて予約を確定・解放する。
  private async attemptModel(
    messages: ChatMessage[],
    options: AiRouterChatOptions,
    maxOutputTokens: number,
    snapshot: OpenAiUsageSnapshot,
    model: string,
  ): Promise<AiAttemptOutcome> {
    const reservationId = this.reservationId();
    const reservedTokens = reservationEstimate(messages, maxOutputTokens);
    const reservation = await this.budget.tryReserve({
      reservationId,
      provider: "openai",
      usageDate: snapshot.usageDate,
      reservedTokens,
      threshold: this.config.OPENAI_FALLBACK_THRESHOLD,
      snapshot: { orgTargetTokens: snapshot.organizationTokens, botReportedTokens: snapshot.botProjectTokens },
    });
    if (!reservation.allowed) return { ok: false, reason: "budget_threshold" };

    let result: OpenAiResponsesResult;
    try {
      result = await this.send(messages, {
        signal: options.signal,
        thinking: options.thinking,
        maxOutputTokens,
        sanitizeOutput: options.sanitizeOutput,
        timeoutMs: options.timeoutMs,
      }, model);
    } catch (error) {
      const typed = error instanceof AiRequestError
        ? error
        : new AiRequestError("invalid_response", "OpenAI adapter returned an unexpected error.", { cause: error });
      await settleFailedReservation(this.budget, reservationId, typed);
      if (typed.kind === "caller_abort") throw typed;
      const fallbackReason = fallbackForOpenAiError(typed);
      if (!fallbackReason) throw typed;
      return { ok: false, reason: fallbackReason };
    }
    await this.budget.settle(reservationId, result.usageTotalTokens);
    return {
      ok: true,
      result: { ...result, provider: "openai", usageTotalTokens: result.usageTotalTokens },
    };
  }
}
