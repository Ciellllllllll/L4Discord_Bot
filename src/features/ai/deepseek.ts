import type { AppConfig } from "../../core/config.js";
import { fetchWithLimits } from "../../core/http/fetchWithLimits.js";
import { type ChatMessage, sanitizeAiText } from "./chatTypes.js";
import { setTimeout as delay } from "node:timers/promises";

const DEFAULT_BASE = "https://api.deepseek.com";
const RETRY_BASE_DELAY_MS = 400;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429]);
// 制限時間切れは、1回の呼び出しでこの回数（初回を含む）までで打ち切る。
const MAX_TIMEOUT_ATTEMPTS = 2;

export type { ChatMessage } from "./chatTypes.js";

// 画像入力は deepseek-flash のみ対応（https://api-docs.deepseek.com/guides/vision/）
export type DeepSeekContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export type DeepSeekMessage = ChatMessage | { role: "user"; content: DeepSeekContentPart[] };

export type DeepSeekResult = {
  content: string;
  ms: number;
  model: string;
};

export type DeepSeekRequestOptions = {
  signal?: AbortSignal;
  temperature?: number;
  model?: string;
  thinking?: boolean;
  reasoningEffort?: "high" | "max";
    // false のとき @everyone 等のサニタイズをしない（分類器など）

  sanitizeOutput?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  // テストで待ち時間を省くための、試行ごとの再送待ち（ミリ秒）。
  retryDelaysMs?: readonly number[];
};

// DeepSeek（OpenAI 互換）chat completions。`third` に AbortSignal かオプションオブジェクトを渡せる。
// レスポンスサイズは AI_MAX_RESPONSE_BYTES で制限（fetchWithLimits）。

export async function deepseekChat(
  config: AppConfig,
  messages: DeepSeekMessage[],
  third?: AbortSignal | DeepSeekRequestOptions,
): Promise<DeepSeekResult> {
  const options: DeepSeekRequestOptions =
    third instanceof AbortSignal ? { signal: third } : { ...(third ?? {}) };

  const base = (config.DEEPSEEK_API_BASE ?? DEFAULT_BASE).replace(/\/$/, "");
  const url = `${base}/chat/completions`;
  const model = options.model ?? config.DEEPSEEK_MODEL;
  const thinking = options.thinking ?? config.DEEPSEEK_THINKING_ENABLED;
  const reasoningEffort = options.reasoningEffort ?? config.DEEPSEEK_THINKING_EFFORT;
  const apiKey = config.DEEPSEEK_API_KEY.trim();
  if (!apiKey) {
    throw new Error("DEEPSEEK_API_KEY is not set. Set it in .env to use AI features.");
  }
  const temperature = options.temperature ?? config.AI_TEMPERATURE;
  const timeoutMs = options.timeoutMs ?? config.AI_REQUEST_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? config.AI_MAX_RETRIES;
  const sanitize = options.sanitizeOutput !== false;
  const maxResponseBytes = config.AI_MAX_RESPONSE_BYTES;

  const startedTotal = Date.now();
  let lastErr: unknown;
  let timeoutAttempts = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let isRetryable = true;

    try {
      const res = await fetchWithLimits(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            ...(thinking ? { reasoning_effort: reasoningEffort } : { temperature }),
            thinking: { type: thinking ? "enabled" : "disabled" },
            messages,
          }),
        },
        {
          timeoutMs,
          maxResponseBytes,
          outerSignal: options.signal,
        },
      );

      if (!res.ok) {
        await res.text();
        // 4xx のうち 408（時間切れ）と 429（レート制限）以外は、送り直しても直らない。
        isRetryable = res.status < 400
          || res.status >= 500
          || RETRYABLE_HTTP_STATUSES.has(res.status);
        throw new Error(`DeepSeek HTTP ${res.status}`);
      }
      let body: {
        model?: unknown;
        choices?: Array<{ message?: { content?: string } }>;
      };
      try {
        body = await res.json() as typeof body;
      } catch {
        throw new Error("DeepSeek returned invalid JSON");
      }
      const raw = body.choices?.[0]?.message?.content?.trim() ?? "";
      const content = sanitize ? sanitizeAiText(raw) : raw;
      const responseModel = typeof body.model === "string" && body.model.trim()
        ? body.model.trim()
        : model;
      return { content, ms: Date.now() - startedTotal, model: responseModel };
    } catch (e) {
      lastErr = e;
      // fetchWithLimits の制限時間切れは DOMException の TimeoutError。呼び出し元の signal による中止は除外する。
      const isRequestTimeout = e instanceof DOMException
        && e.name === "TimeoutError"
        && !options.signal?.aborted;
      if (isRequestTimeout) {
        timeoutAttempts += 1;
      }
      if (
        !isRetryable
        || attempt >= maxRetries
        || timeoutAttempts >= MAX_TIMEOUT_ATTEMPTS
      ) {
        break;
      }
      const retryDelayMs = options.retryDelaysMs?.[attempt] ?? RETRY_BASE_DELAY_MS * (attempt + 1);
      if (retryDelayMs > 0) {
        await delay(retryDelayMs);
      }
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error("DeepSeek request failed");
}
