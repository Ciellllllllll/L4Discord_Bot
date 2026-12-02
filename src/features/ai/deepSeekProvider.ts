import type { AppConfig } from "../../core/config.js";
import { AiRequestError } from "./aiRequestError.js";
import { deepSeekModel, nextUtcMidnight } from "./aiRouterHelpers.js";
import type {
  AiAttemptOutcome,
  AiChatResult,
  AiFallbackReason,
  AiProviderModule,
  AiRouterChatOptions,
  AiTask,
} from "./aiRouterTypes.js";
import type { ChatMessage } from "./chatTypes.js";
import { deepseekChat, type DeepSeekMessage, type DeepSeekRequestOptions, type DeepSeekResult } from "./deepseek.js";

export type DeepSeekChat = (messages: DeepSeekMessage[], options: DeepSeekRequestOptions) => Promise<DeepSeekResult>;

type DeepSeekProviderConfig = Pick<AppConfig, "DEEPSEEK_MODEL" | "SENRYU_AI_REVIEW_MODEL">;

// AI の提供元: DeepSeek。ほかの提供元が使えないときの代わりも担当する。
export class DeepSeekProvider implements AiProviderModule {
  private readonly send: DeepSeekChat;

  constructor(private readonly config: DeepSeekProviderConfig, send?: DeepSeekChat) {
    this.send = send ?? ((messages, options) => deepseekChat(config as AppConfig, messages, options));
  }

  async getStatus(): ReturnType<AiProviderModule["getStatus"]> {
    return {
      effectiveProvider: "deepseek",
      fallbackReason: "manual_deepseek",
      resetAtUtc: nextUtcMidnight(),
    };
  }

  async attempt(): Promise<AiAttemptOutcome> {
    return { ok: false, reason: "manual_deepseek" };
  }

  // DeepSeek へ依頼する。理由は、DeepSeek を使った経緯として結果に残す。
  async chat(
    task: AiTask,
    messages: ChatMessage[],
    options: AiRouterChatOptions,
    fallbackReason: AiFallbackReason,
  ): Promise<AiChatResult> {
    let input: DeepSeekMessage[] = messages;
    if (options.imageDataUrl) {
      const last = messages.at(-1);
      if (last?.role !== "user") throw new AiRequestError("configuration", "Image input requires a final user message.");
      input = [...messages.slice(0, -1), { role: "user", content: [
        { type: "text", text: last.content },
        { type: "image_url", image_url: { url: options.imageDataUrl } },
      ] }];
    }
    const result = await this.send(input, {
      signal: options.signal,
      thinking: options.thinking,
      sanitizeOutput: options.sanitizeOutput,
      temperature: options.temperature,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
      model: options.imageDataUrl ? "deepseek-flash" : deepSeekModel(this.config, task),
    });
    if (!result.content.trim()) {
      throw new AiRequestError("invalid_response", "DeepSeek returned an empty response.");
    }
    return { ...result, provider: "deepseek", fallbackReason };
  }
}
