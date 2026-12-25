import { createHash } from "node:crypto";
import type { CoreDeps } from "../../core/deps.js";
import { readResponseArrayBufferWithLimit } from "../../core/http/fetchWithLimits.js";
import { INFERENCE_CODE_SOURCE_ID } from "./inferenceCodeSource.js";
import { INFERENCE_REPOSITORY_SOURCE_ID } from "./inferenceRepositorySource.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";

// Gemini Decisions API で、テキスト抽出系の候補が本物の新モデルかを判定する処理。
const DECISIONS_API_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
const DECISION_MODEL = "gemini-decision-2";
const DECISION_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 128 * 1024;
const MAX_DECISION_CONTEXT_CHARS = 1_500;
const MAX_CANDIDATES_PER_SCAN = 20;
const DECISION_PASS_THRESHOLD = 0.5;
const MAX_CONCURRENT_DECISIONS = 5;
const MAX_REJECTED_CACHE_SIZE = 500;
const CIRCUIT_BREAK_STATUSES = new Set([400, 401, 403, 404, 429]);

export type DecisionFilterDeps = Pick<CoreDeps, "config" | "log">;

export type DecisionSourceModels = {
  source: Pick<ModelTrackerSource, "id" | "label">;
  models: readonly TrackedModel[];
};

export type RejectedCandidateCache = {
  has(sourceId: string, model: Pick<TrackedModel, "modelId" | "url" | "decisionContext">): boolean;
  add(sourceId: string, model: Pick<TrackedModel, "modelId" | "url" | "decisionContext">): void;
};

type DecisionQuestion = {
  type: "noul";
  instructions: string;
};

type DecisionsApiResponse = {
  answers?: Record<string, { noul?: unknown }>;
};

class DecisionsHttpError extends Error {
  constructor(readonly status: number) {
    super(`Gemini Decisions API returned HTTP ${status}`);
  }
}

const PR_QUESTIONS: Readonly<Record<string, DecisionQuestion>> = {
  is_new_model_support: {
    type: "noul",
    instructions:
      "Does any PR or repository change in the context add initial support, registration, "
      + "pricing, or modeling code for a NEW AI model (or new model version/variant)? Answer "
      + "false if all items are only performance optimizations ([Perf]), bug fixes, refactoring, "
      + "docs updates, or tokenizer/chat-template tweaks for an existing model.",
  },
  is_real_model_mention: {
    type: "noul",
    instructions:
      "Does the extracted candidate model ID actually refer to a distinct AI model name in "
      + "this context? Answer false if it is a misparsed number (tool count, error code, "
      + "tokenizer version) or a generic helper/utility file.",
  },
};

const TEXT_SOURCE_QUESTIONS: Readonly<Record<string, DecisionQuestion>> = {
  is_real_model_mention: {
    type: "noul",
    instructions:
      "Does the extracted candidate model ID refer to an actual AI model name (or version) "
      + "in this context? Answer false if it is a placeholder, page slug, CLI/product/feature "
      + "name, infrastructure status item, or research method name rather than an AI model.",
  },
  is_model_announcement_or_entry: {
    type: "noul",
    instructions:
      "Does any snippet in this context announce, list, or document this AI model itself as a "
      + "product/release or model catalog entry? Answer false if it is only a research paper "
      + "evaluating/using an existing model, an unrelated blog/article title, or a passing mention.",
  },
};

function rejectedCacheKey(
  sourceId: string,
  model: Pick<TrackedModel, "modelId" | "url" | "decisionContext">,
): string {
  // API 送信と同じ1,500文字切り詰め後にハッシュ化し、SlicedString 参照保持と1,500文字以降の差分によるミスを防ぐ
  const raw = `${sourceId}\0${model.modelId}\0${model.url ?? ""}\0${truncateContext(model.decisionContext ?? "")}`;
  return createHash("sha256").update(raw).digest("hex");
}

/** 誤検知として除外した候補を LRU で記憶するキャッシュ。同じ候補の再判定を防ぐ。 */
export function createRejectedCandidateCache(
  maxSize = MAX_REJECTED_CACHE_SIZE,
): RejectedCandidateCache {
  const entries = new Set<string>();
  return {
    has(sourceId, model) {
      if (!model.decisionContext) {
        return false;
      }
      const key = rejectedCacheKey(sourceId, model);
      if (!entries.has(key)) {
        return false;
      }
      // LRU: 参照された候補を末尾へ移し、恒常的な誤検知が追い出されにくくする
      entries.delete(key);
      entries.add(key);
      return true;
    },
    add(sourceId, model) {
      if (!model.decisionContext) {
        return;
      }
      const key = rejectedCacheKey(sourceId, model);
      if (entries.has(key)) {
        entries.delete(key);
        entries.add(key);
        return;
      }
      if (entries.size >= maxSize) {
        const oldest = entries.values().next().value;
        if (oldest !== undefined) {
          entries.delete(oldest);
        }
      }
      entries.add(key);
    },
  };
}

function isCodeChangeSource(sourceId: string): boolean {
  return sourceId === INFERENCE_CODE_SOURCE_ID || sourceId === INFERENCE_REPOSITORY_SOURCE_ID;
}

function truncateContext(context: string): string {
  if (context.length <= MAX_DECISION_CONTEXT_CHARS) {
    return context;
  }
  return `${context.slice(0, MAX_DECISION_CONTEXT_CHARS)}...`;
}

/** 1件のモデル候補を Gemini Decisions API で判定し、通過可否とスコアを返す。 */
async function evaluateCandidate(
  apiKey: string,
  source: Pick<ModelTrackerSource, "id" | "label">,
  model: TrackedModel,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<{ isAccepted: boolean; scores: Record<string, number> }> {
  // 情報源の種類に合う質問セットと入力文を組み立てる
  const questions = isCodeChangeSource(source.id) ? PR_QUESTIONS : TEXT_SOURCE_QUESTIONS;
  const input = [
    `Source: ${source.label} (${source.id})`,
    `Vendor: ${model.vendor}`,
    `Extracted candidate model ID: ${model.modelId}`,
    model.url ? `URL: ${model.url}` : null,
    `Context:\n${truncateContext(model.decisionContext ?? "")}`,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");

  // タイムアウト・応答サイズ上限付きで Decisions API を呼ぶ
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(DECISION_TIMEOUT_MS)]);
  const response = await fetchImpl(DECISIONS_API_URL, {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: DECISION_MODEL, input, questions }),
    signal: requestSignal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new DecisionsHttpError(response.status);
  }

  // 応答サイズを制限して JSON を読み、各質問の noul 確率を検証する
  const buffer = await readResponseArrayBufferWithLimit(response, MAX_RESPONSE_BYTES);
  const body = JSON.parse(new TextDecoder().decode(buffer)) as DecisionsApiResponse | null;
  const scores: Record<string, number> = {};
  for (const questionId of Object.keys(questions)) {
    const score = body?.answers?.[questionId]?.noul;
    if (typeof score !== "number" || !Number.isFinite(score)) {
      throw new Error(`Gemini Decisions API missing numeric noul for ${questionId}`);
    }
    scores[questionId] = score;
  }
  const isAccepted = Object.values(scores).every((score) => score >= DECISION_PASS_THRESHOLD);
  return { isAccepted, scores };
}

/**
 * テキスト抽出系の新着候補を Gemini Decisions API で審査し、誤検知と判定されたモデルのキーを返す。
 * GEMINI_API_KEY が未設定のときや API 障害時は、通知を止めないため候補を通過させる。
 */
export async function filterModelsWithDecisionsApi(
  ctx: DecisionFilterDeps,
  signal: AbortSignal,
  sourceModelsList: readonly DecisionSourceModels[],
  rejectedCache: RejectedCandidateCache,
  fetchImpl: typeof fetch = fetch,
  maxCandidatesPerScan = MAX_CANDIDATES_PER_SCAN,
): Promise<Set<string>> {
  const rejectedKeys = new Set<string>();
  const apiKey = ctx.config.GEMINI_API_KEY;
  if (!apiKey || signal.aborted) {
    return rejectedKeys;
  }

  // decisionContext を持つ候補だけを対象に、キャッシュ済みを先に振り分ける
  const pending: { source: Pick<ModelTrackerSource, "id" | "label">; model: TrackedModel }[] = [];
  for (const { source, models } of sourceModelsList) {
    for (const model of models) {
      if (!model.decisionContext) {
        continue;
      }
      if (rejectedCache.has(source.id, model)) {
        rejectedKeys.add(model.key);
        continue;
      }
      pending.push({ source, model });
    }
  }
  if (pending.length === 0) {
    return rejectedKeys;
  }

  // 1スキャンあたりの呼出件数を制限し、大量マッチ時の課金増大やスキャン停滞を防ぐ
  const targets = pending.slice(0, maxCandidatesPerScan);
  if (pending.length > maxCandidatesPerScan) {
    ctx.log.warn(
      { candidateCount: pending.length, limit: maxCandidatesPerScan },
      "model tracker Decisions API candidate limit exceeded; allowing remaining candidates",
    );
  }

  // 並列数を抑えながら候補を順に判定し、401/403/429 時はスキャン内の残りを打ち切る
  let nextIndex = 0;
  let isCircuitBroken = false;
  const runWorker = async () => {
    while (nextIndex < targets.length) {
      if (signal.aborted || isCircuitBroken) {
        return;
      }
      const item = targets[nextIndex]!;
      nextIndex += 1;
      try {
        const result = await evaluateCandidate(
          apiKey,
          item.source,
          item.model,
          signal,
          fetchImpl,
        );
        if (!result.isAccepted) {
          rejectedCache.add(item.source.id, item.model);
          rejectedKeys.add(item.model.key);
          ctx.log.info(
            {
              sourceId: item.source.id,
              modelKey: item.model.key,
              modelId: item.model.modelId,
              scores: result.scores,
            },
            "model tracker candidate rejected by Gemini Decisions API",
          );
        }
      } catch (err) {
        if (signal.aborted) {
          return;
        }
        if (err instanceof DecisionsHttpError && CIRCUIT_BREAK_STATUSES.has(err.status)) {
          if (!isCircuitBroken) {
            isCircuitBroken = true;
            ctx.log.warn(
              { err, status: err.status, sourceId: item.source.id },
              "model tracker Decisions API circuit broken for this scan; allowing remaining candidates",
            );
          }
          return;
        }
        ctx.log.warn(
          { err, sourceId: item.source.id, modelKey: item.model.key },
          "model tracker Decisions API check failed; allowing candidate",
        );
      }
    }
  };

  const workerCount = Math.min(MAX_CONCURRENT_DECISIONS, targets.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return rejectedKeys;
}
