import type { AppConfig } from "../../core/config.js";
import { fetchSourceJson, fetchSourceStatus } from "./fetchSourceJson.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { modelKey } from "./modelTrackerVendors.js";
import {
  parseOpenAiStyleModels,
  resolveDeepSeekApiBase,
  trimTrailingSlash,
} from "./vendorApiSources.js";

// 公開中の最新モデルから次の世代の名前を予想し、公式 API に「その名前のモデルはあるか」を問い合わせる情報源。
// 問い合わせるのはモデルの情報だけで、モデルは呼び出さない（利用料はかからない）。

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
// 1回の確認で問い合わせる名前の数。API の回数制限に影響しない少なさにする。
const MAX_CANDIDATES = 8;

type ModelProbeSourceConfig = Pick<
  AppConfig,
  "OPENAI_API_KEY" | "OPENAI_API_BASE" | "DEEPSEEK_API_KEY" | "DEEPSEEK_API_BASE"
>;

type ProbeTarget = {
  id: string;
  vendor: string;
  label: string;
  apiBase: string;
  apiKey: string;
  // 版番号の前までの、モデル ID の先頭
  idPrefix: string;
};

/**
 * 公開中のモデル ID から、次に出そうな ID を作る（"gpt-6.3-astra" → "gpt-6.4-astra" と "gpt-7"）。
 * 最新の世代にある製品（"astra"、"sol" など）ごとに、小数点以下を1つ進めたものと、次の世代を候補にする。
 */
export function guessNextModelIds(publishedIds: readonly string[], idPrefix: string): string[] {
  const idPattern = new RegExp(`^${idPrefix}(\\d+)(?:\\.(\\d+))?(?:-([a-z]+))?$`);
  const models = publishedIds.flatMap((modelId) => {
    const match = modelId.match(idPattern);
    if (!match) {
      return [];
    }
    return [{ major: Number(match[1]), minor: Number(match[2] ?? 0), product: match[3] ?? "" }];
  });
  if (models.length === 0) {
    return [];
  }

  // 最新の世代の、製品ごとの最新版を調べる
  const newestMajor = Math.max(...models.map(({ major }) => major));
  const newestMinors = new Map<string, number>();
  for (const { major, minor, product } of models) {
    if (major === newestMajor) {
      newestMinors.set(product, Math.max(minor, newestMinors.get(product) ?? 0));
    }
  }

  // 新しい版の製品から順に、次の版を候補にする
  const nextMinorIds = [...newestMinors]
    .sort(([, left], [, right]) => right - left)
    .map(([product, minor]) => (
      [`${idPrefix}${newestMajor}.${minor + 1}`, product].filter(Boolean).join("-")
    ));
  return [`${idPrefix}${newestMajor + 1}`, ...nextMinorIds].slice(0, MAX_CANDIDATES);
}

/**
 * 問い合わせの応答から、モデルが存在すると言えるかを判断する。
 * 200 は使える、403 はあるが権限が無い。404 などは、あるとは言えない。
 * 401（API キーの問題）と、429・5xx（混雑・障害）は、あるかどうかが分からないので、情報源の失敗として扱う。
 * 「ない」とみなすと、初回の記録から漏れたモデルが、次の確認で新着として通知されてしまう。
 */
export function isExistingModelStatus(status: number): boolean {
  if (status === 401 || status === 429 || status >= 500) {
    throw new Error(`model probe failed with HTTP ${status}`);
  }
  return status === 200 || status === 403;
}

function createProbeSource(target: ProbeTarget): ModelTrackerSource {
  const { vendor, label, idPrefix } = target;
  const modelsUrl = `${target.apiBase}/models`;
  const headers = { authorization: `Bearer ${target.apiKey}` };
  const options = { maxResponseBytes: MAX_RESPONSE_BYTES, headers };

  return {
    id: target.id,
    label,
    badge: "LEAK候補",
    stage: "leak",
    isInfrequent: true,
    async fetchModels(signal) {
      // 公開中の一覧から候補を作る。一覧が読めないキーなら、ここで失敗して問い合わせに進まない
      const body = await fetchSourceJson(modelsUrl, options, signal);
      const publishedModels = parseOpenAiStyleModels(body, vendor, label);
      const publishedKeys = new Set(publishedModels.map(({ key }) => key));
      const candidates = guessNextModelIds(publishedModels.map(({ modelId }) => modelId), idPrefix)
        .filter((modelId) => !publishedKeys.has(modelKey(vendor, modelId)));

      // 1つずつ順番に問い合わせる。見つからないのが普通なので、空の一覧も正常な結果として返す
      const models: TrackedModel[] = [];
      for (const modelId of candidates) {
        const url = `${modelsUrl}/${encodeURIComponent(modelId)}`;
        if (isExistingModelStatus(await fetchSourceStatus(url, options, signal))) {
          models.push({ key: modelKey(vendor, modelId), vendor, modelId, name: null, url: null });
        }
      }
      return models;
    },
  };
}

/** API キーが設定されている会社の情報源だけを作る。 */
export function createModelProbeSources(config: ModelProbeSourceConfig): ModelTrackerSource[] {
  const targets: ProbeTarget[] = [
    {
      id: "probe-openai",
      vendor: "openai",
      label: "OpenAI API への問い合わせ",
      apiBase: trimTrailingSlash(config.OPENAI_API_BASE),
      apiKey: config.OPENAI_API_KEY,
      idPrefix: "gpt-",
    },
    {
      id: "probe-deepseek",
      vendor: "deepseek",
      label: "DeepSeek API への問い合わせ",
      apiBase: resolveDeepSeekApiBase(config),
      apiKey: config.DEEPSEEK_API_KEY,
      idPrefix: "deepseek-v",
    },
  ];
  return targets.filter(({ apiKey }) => apiKey !== "").map(createProbeSource);
}
