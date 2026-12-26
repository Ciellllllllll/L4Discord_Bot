import { fetchWithLimits } from "../../core/http/fetchWithLimits.js";
import { AiRequestError } from "./aiRequestError.js";
import { sanitizeAiText } from "./chatTypes.js";
import { usageTotal } from "./openaiResponses.js";

export type OpenAiCompatibleChatRequest = {
  // エラー文に出す提供元の名前
  providerName: string;
  apiBase: string;
  apiKey: string;
  // messages や、提供元ごとに異なる項目（温度・思考量など）を含む送信内容
  body: { model: string } & Record<string, unknown>;
  timeoutMs: number;
  maxResponseBytes: number;
  signal?: AbortSignal;
  // false のとき @everyone 等のサニタイズをしない（分類器など）
  sanitizeOutput?: boolean;
};

export type OpenAiCompatibleChatResult = {
  content: string;
  ms: number;
  model: string;
  usageTotalTokens?: number;
};

// 通信の失敗を、呼び出し元の中止・時間切れ・その他に分ける。
function classifyFetchError(
  error: unknown,
  providerName: string,
  signal?: AbortSignal,
): AiRequestError {
  if (error instanceof AiRequestError) {
    return error;
  }
  if (signal?.aborted) {
    return new AiRequestError("caller_abort", "AI request was cancelled.", { cause: error });
  }
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return new AiRequestError("timeout", `${providerName} request timed out.`, { cause: error });
  }
  return new AiRequestError("network", `${providerName} request failed.`, { cause: error });
}

// AI の通信: OpenAI 互換の chat completions へ1回だけ依頼する。OpenRouter と Gemini が使う。
// リトライはしない。失敗時の切り替えは、呼び出し側（AiProviderRouter の DeepSeek 退避）に任せる。
export async function openAiCompatibleChat(
  request: OpenAiCompatibleChatRequest,
): Promise<OpenAiCompatibleChatResult> {
  const { providerName } = request;
  const startedTotal = Date.now();
  const res = await fetchWithLimits(
    `${request.apiBase.replace(/\/+$/, "")}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${request.apiKey}`,
      },
      body: JSON.stringify(request.body),
    },
    {
      timeoutMs: request.timeoutMs,
      maxResponseBytes: request.maxResponseBytes,
      outerSignal: request.signal,
    },
  ).catch((error: unknown) => {
    throw classifyFetchError(error, providerName, request.signal);
  });

  if (!res.ok) {
    await res.text();
    throw new AiRequestError("http_status", `${providerName} HTTP ${res.status}`, {
      status: res.status,
    });
  }

  let body: {
    model?: unknown;
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { total_tokens?: unknown };
  };
  try {
    body = await res.json() as typeof body;
  } catch {
    throw new AiRequestError("invalid_response", `${providerName} returned invalid JSON`);
  }

  const raw = body.choices?.[0]?.message?.content?.trim() ?? "";
  // 不正な値（小数・負数）だと予算の settle が失敗するため、OpenAI と同じ検証を通す。
  const usageTotalTokens = usageTotal(body);
  if (!raw) {
    throw new AiRequestError("invalid_response", `${providerName} returned an empty response.`, {
      usageTotalTokens,
    });
  }
  const responseModel = typeof body.model === "string" && body.model.trim()
    ? body.model.trim()
    : request.body.model;
  return {
    content: request.sanitizeOutput === false ? raw : sanitizeAiText(raw),
    ms: Date.now() - startedTotal,
    model: responseModel,
    ...(usageTotalTokens === undefined ? {} : { usageTotalTokens }),
  };
}
