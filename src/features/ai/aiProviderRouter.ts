import { randomUUID } from "node:crypto";
import type { AppConfig } from "../../core/config.js";
import type {
  AiProviderBudgetRepository,
  AiProviderSettingsRepository,
} from "./aiProviderRepository.js";
import { AiRequestError } from "./aiRequestError.js";
import type { AiChatResult, AiProviderModule, AiRouterChatOptions, AiRouterStatus, AiTask } from "./aiRouterTypes.js";
import type { ChatMessage } from "./chatTypes.js";
import { DeepSeekProvider, type DeepSeekChat } from "./deepSeekProvider.js";
import { GeminiProvider, type GeminiChat } from "./geminiProvider.js";
import { OpenAiProvider, type OpenAiChat, type UsageReader } from "./openAiProvider.js";
import { OpenRouterProvider, type OpenRouterChat } from "./openRouterProvider.js";
import type { AiProvider, AiRoutePreference } from "./providerTypes.js";

export type {
  AiChatResult,
  AiFallbackReason,
  AiRouterChatOptions,
  AiRouterStatus,
  AiTask,
} from "./aiRouterTypes.js";

type RouterConfig = Pick<AppConfig,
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
  | "OPENROUTER_API_KEY"
  | "OPENROUTER_API_BASE"
  | "OPENROUTER_MODEL"
  | "OPENROUTER_DAILY_TOKEN_LIMIT"
  | "GEMINI_API_KEY"
  | "AI_TEMPERATURE"
  | "AI_MAX_RETRIES"
  | "AI_REQUEST_TIMEOUT_MS"
  | "AI_MAX_RESPONSE_BYTES"
  | "DEEPSEEK_MODEL"
  | "SENRYU_AI_REVIEW_MODEL"
>;

export type AiProviderRouterDeps = {
  usageClient?: UsageReader;
  openAiChat?: OpenAiChat;
  deepSeekChat?: DeepSeekChat;
  openRouterChat?: OpenRouterChat;
  geminiChat?: GeminiChat;
  reservationId?: () => string;
};

// AI の依頼を、サーバーの設定とタスクに応じた提供元へ振り分ける。
export class AiProviderRouter {
  private readonly deepSeek: DeepSeekProvider;
  private readonly providers: Record<AiProvider, AiProviderModule>;

  constructor(
    config: RouterConfig,
    private readonly settings: AiProviderSettingsRepository,
    budget: AiProviderBudgetRepository,
    deps: AiProviderRouterDeps = {},
  ) {
    const reservationId = deps.reservationId ?? randomUUID;
    this.deepSeek = new DeepSeekProvider(config, deps.deepSeekChat);
    this.providers = {
      deepseek: this.deepSeek,
      openrouter: new OpenRouterProvider(config, budget, reservationId, deps.openRouterChat),
      gemini: new GeminiProvider(config, deps.geminiChat),
      openai: new OpenAiProvider(config, budget, reservationId, deps),
    };
  }

  async setPreference(guildId: string, preference: AiRoutePreference): Promise<void> {
    await this.settings.setPreference(guildId, preference);
  }

  async getPreference(guildId: string): Promise<AiRoutePreference> {
    return this.settings.getPreference(guildId);
  }

  async getStatus(guildId: string): Promise<AiRouterStatus> {
    const preference = await this.settings.getPreference(guildId);
    const status = await this.providers[preference.provider].getStatus(preference);
    return {
      preferredProvider: preference.provider,
      preferredOpenAiModel: preference.openAiModel,
      ...status,
    };
  }

  async chat(
    guildId: string,
    task: AiTask,
    messages: ChatMessage[],
    options: AiRouterChatOptions,
  ): Promise<AiChatResult> {
    if (options.signal?.aborted) {
      throw new AiRequestError("caller_abort", "AI request was cancelled before dispatch.");
    }
    if (options.imageDataUrl) {
      if (task !== "answer") throw new AiRequestError("configuration", "Images are only supported for answers.");
      return this.deepSeek.chat(task, messages, options, "task_policy_deepseek");
    }
    if (task === "prompt_generator") {
      return this.deepSeek.chat(task, messages, options, "task_policy_deepseek");
    }

    // 選ばれた提供元で答えられなかったときは、DeepSeek へ切り替える。
    const preference = await this.settings.getPreference(guildId);
    const attempt = await this.providers[preference.provider].attempt(task, messages, options, preference);
    if (attempt.ok) return attempt.result;
    return this.deepSeek.chat(task, messages, options, attempt.reason);
  }
}
