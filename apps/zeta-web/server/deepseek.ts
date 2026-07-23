import { z } from "zod";
import type { DeepSeekClient, PromptMessage } from "./conversation.js";

export type DeepSeekErrorCode =
  | "rate_limited"
  | "provider_unavailable"
  | "timeout"
  | "provider_rejected"
  | "invalid_response";

export class DeepSeekRequestError extends Error {
  constructor(
    public readonly code: DeepSeekErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface DeepSeekHttpClientOptions {
  apiKey: string;
  baseUrl: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  redirect?: NonNullable<RequestInit["redirect"]>;
}

const streamChunkSchema = z.object({
  model: z.string().optional(),
  choices: z.array(z.object({
    delta: z.object({ content: z.string().optional() }).default({}),
    finish_reason: z.string().nullable().optional(),
  })).default([]),
});

function errorForStatus(status: number): DeepSeekRequestError {
  if (status === 429) return new DeepSeekRequestError("rate_limited", "DeepSeek rate limit reached");
  if (status >= 500) return new DeepSeekRequestError("provider_unavailable", "DeepSeek is unavailable");
  return new DeepSeekRequestError("provider_rejected", "DeepSeek rejected the request");
}

function endpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

export class DeepSeekHttpClient implements DeepSeekClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: DeepSeekHttpClientOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 90_000;
  }

  private async request(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await this.fetchImpl(endpoint(this.options.baseUrl), {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        redirect: this.options.redirect,
        signal: combined,
      });
      if (!response.ok) throw errorForStatus(response.status);
      return response;
    } catch (error) {
      if (error instanceof DeepSeekRequestError) throw error;
      if (combined.aborted) throw new DeepSeekRequestError("timeout", "DeepSeek request timed out");
      throw new DeepSeekRequestError("provider_unavailable", "DeepSeek request failed");
    }
  }

  async stream(value: {
    model: string;
    messages: PromptMessage[];
    signal?: AbortSignal;
  }): Promise<{ actualModel: string; chunks: AsyncIterable<string> }> {
    const response = await this.request({
      model: value.model,
      messages: value.messages,
      stream: true,
    }, value.signal);
    if (!response.body) throw new DeepSeekRequestError("invalid_response", "DeepSeek returned no stream");

    const body = response.body;
    let actualModel = value.model;
    return {
      get actualModel() {
        return actualModel;
      },
      chunks: (async function* () {
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let terminalReceived = false;
        try {
          while (true) {
            const result = await reader.read();
            if (result.done) break;
            buffer += decoder.decode(result.value, { stream: true });
            const events = buffer.split(/\r?\n\r?\n/);
            buffer = events.pop() ?? "";
            for (const event of events) {
              for (const line of event.split(/\r?\n/)) {
                if (!line.startsWith("data:")) continue;
                const data = line.slice(5).trim();
                if (!data) continue;
                if (data === "[DONE]") {
                  terminalReceived = true;
                  continue;
                }
                const parsed = streamChunkSchema.safeParse(JSON.parse(data));
                if (!parsed.success) throw new DeepSeekRequestError("invalid_response", "Invalid DeepSeek stream");
                if (parsed.data.model) actualModel = parsed.data.model;
                for (const choice of parsed.data.choices) {
                  if (!choice.finish_reason) continue;
                  if (choice.finish_reason === "stop") {
                    terminalReceived = true;
                  } else if (choice.finish_reason === "length") {
                    throw new DeepSeekRequestError("invalid_response", "DeepSeek output was truncated");
                  } else {
                    throw new DeepSeekRequestError("provider_rejected", "DeepSeek stopped generation");
                  }
                }
                const delta = parsed.data.choices[0]?.delta.content;
                if (delta) yield delta;
              }
            }
          }
          if (buffer.trim()) {
            for (const line of buffer.split(/\r?\n/)) {
              if (!line.startsWith("data:")) continue;
              const data = line.slice(5).trim();
              if (!data) continue;
              if (data === "[DONE]") {
                terminalReceived = true;
                continue;
              }
              const parsed = streamChunkSchema.safeParse(JSON.parse(data));
              if (!parsed.success) throw new DeepSeekRequestError("invalid_response", "Invalid DeepSeek stream");
              if (parsed.data.model) actualModel = parsed.data.model;
              for (const choice of parsed.data.choices) {
                if (!choice.finish_reason) continue;
                if (choice.finish_reason === "stop") {
                  terminalReceived = true;
                } else if (choice.finish_reason === "length") {
                  throw new DeepSeekRequestError("invalid_response", "DeepSeek output was truncated");
                } else {
                  throw new DeepSeekRequestError("provider_rejected", "DeepSeek stopped generation");
                }
              }
              const delta = parsed.data.choices[0]?.delta.content;
              if (delta) yield delta;
            }
          }
          if (!terminalReceived) {
            throw new DeepSeekRequestError("invalid_response", "DeepSeek stream ended before completion");
          }
        } finally {
          reader.releaseLock();
        }
      })(),
    };
  }

  async json(value: {
    model: string;
    messages: PromptMessage[];
    signal?: AbortSignal;
  }): Promise<{ actualModel: string; value: unknown }> {
    const response = await this.request({
      model: value.model,
      messages: value.messages,
      stream: false,
      response_format: { type: "json_object" },
    }, value.signal);
    const parsed = z.object({
      model: z.string().optional(),
      choices: z.array(z.object({
        message: z.object({ content: z.string() }),
      })).min(1),
    }).safeParse(await response.json());
    if (!parsed.success) throw new DeepSeekRequestError("invalid_response", "Invalid DeepSeek response");
    try {
      return {
        actualModel: parsed.data.model ?? value.model,
        value: JSON.parse(parsed.data.choices[0]!.message.content) as unknown,
      };
    } catch {
      throw new DeepSeekRequestError("invalid_response", "DeepSeek returned invalid JSON");
    }
  }
}
