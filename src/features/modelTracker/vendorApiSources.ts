import type { AppConfig } from "../../core/config.js";
import { fetchSourceJson } from "./fetchSourceJson.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

// 各社の公式のモデル一覧 API。どれも一覧の取得だけなら利用料はかからない（トークンを使わない）。
// 一覧は数百件程度なので、応答の上限は小さめにする。
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_DEEPSEEK_API_BASE = "https://api.deepseek.com";
const OFFICIAL_API_BADGE = "公式API";
const ANTHROPIC_MODELS_URL = "https://api.anthropic.com/v1/models?limit=1000";
const ANTHROPIC_API_VERSION = "2026-10-21";
// Gemini は1ページ最大1000件。現在は数十件なので、1回の取得で全件が返る。
const GEMINI_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000";

export type VendorApiSourceConfig = Pick<
  AppConfig,
  | "OPENAI_API_KEY"
  | "OPENAI_API_BASE"
  | "DEEPSEEK_API_KEY"
  | "DEEPSEEK_API_BASE"
  | "ANTHROPIC_API_KEY"
  | "GEMINI_API_KEY"
>;

type ListItem = Record<string, unknown>;

function readList(body: unknown, field: string, sourceName: string): ListItem[] {
  const list = (body as Record<string, unknown> | null)?.[field];
  if (!Array.isArray(list)) {
    throw new Error(`${sourceName} model list has no ${field} array`);
  }
  return list as ListItem[];
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * OpenAI 形式（{ data: [{ id }] }）の一覧を変換する。OpenAI と DeepSeek が同じ形式。
 * "ft:gpt-4o:org::id" のような自分の組織の追加学習モデルは、新モデルではないので除く。
 */
export function parseOpenAiStyleModels(
  body: unknown,
  vendor: string,
  sourceName: string,
): TrackedModel[] {
  const entries: SourceModelEntry[] = [];
  for (const item of readList(body, "data", sourceName)) {
    const id = optionalString(item.id);
    if (!id || id.includes(":")) {
      continue;
    }
    entries.push({ vendor, modelId: id, name: null, url: null });
  }
  return toTrackedModels(sourceName, entries);
}

/** Anthropic の一覧（{ data: [{ id, display_name }] }）を変換する。 */
function parseAnthropicModels(body: unknown): TrackedModel[] {
  const entries: SourceModelEntry[] = [];
  for (const item of readList(body, "data", "Anthropic API")) {
    const id = optionalString(item.id);
    if (!id) {
      continue;
    }
    const name = optionalString(item.display_name);
    entries.push({ vendor: "anthropic", modelId: id, name, url: null });
  }
  return toTrackedModels("Anthropic API", entries);
}

/** Gemini の一覧（{ models: [{ name: "models/gemini-...", displayName }] }）を変換する。 */
export function parseGeminiModels(body: unknown): TrackedModel[] {
  const entries: SourceModelEntry[] = [];
  for (const item of readList(body, "models", "Gemini API")) {
    const name = optionalString(item.name);
    if (!name) {
      continue;
    }
    const modelId = name.replace(/^models\//, "");
    entries.push({ vendor: "google", modelId, name: optionalString(item.displayName), url: null });
  }
  return toTrackedModels("Gemini API", entries);
}

export function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export function resolveDeepSeekApiBase(
  config: Pick<VendorApiSourceConfig, "DEEPSEEK_API_BASE">,
): string {
  return trimTrailingSlash(config.DEEPSEEK_API_BASE ?? DEFAULT_DEEPSEEK_API_BASE);
}

/**
 * API キーが設定されている会社の情報源だけを作る。
 * キーが無い会社は、毎回の失敗ログを出さないよう一覧に入れない。
 */
export function createVendorApiSources(config: VendorApiSourceConfig): ModelTrackerSource[] {
  const sources: ModelTrackerSource[] = [];

  if (config.OPENAI_API_KEY) {
    const url = `${trimTrailingSlash(config.OPENAI_API_BASE)}/models`;
    const headers = { authorization: `Bearer ${config.OPENAI_API_KEY}` };
    const options = { maxResponseBytes: MAX_RESPONSE_BYTES, headers };
    sources.push({
      id: "openai-api",
      label: "OpenAI API",
      badge: OFFICIAL_API_BADGE,
      stage: "release",
      async fetchModels(signal) {
        const body = await fetchSourceJson(url, options, signal);
        return parseOpenAiStyleModels(body, "openai", "OpenAI API");
      },
    });
  }

  if (config.ANTHROPIC_API_KEY) {
    const headers = {
      "x-api-key": config.ANTHROPIC_API_KEY,
      "anthropic-version": ANTHROPIC_API_VERSION,
    };
    const options = { maxResponseBytes: MAX_RESPONSE_BYTES, headers };
    sources.push({
      id: "anthropic-api",
      label: "Anthropic API",
      badge: OFFICIAL_API_BADGE,
      stage: "release",
      async fetchModels(signal) {
        const body = await fetchSourceJson(ANTHROPIC_MODELS_URL, options, signal);
        return parseAnthropicModels(body);
      },
    });
  }

  if (config.GEMINI_API_KEY) {
    const headers = { "x-goog-api-key": config.GEMINI_API_KEY };
    const options = { maxResponseBytes: MAX_RESPONSE_BYTES, headers };
    sources.push({
      id: "gemini-api",
      label: "Gemini API",
      badge: OFFICIAL_API_BADGE,
      stage: "release",
      async fetchModels(signal) {
        const body = await fetchSourceJson(GEMINI_MODELS_URL, options, signal);
        return parseGeminiModels(body);
      },
    });
  }

  if (config.DEEPSEEK_API_KEY) {
    const url = `${resolveDeepSeekApiBase(config)}/models`;
    const headers = { authorization: `Bearer ${config.DEEPSEEK_API_KEY}` };
    const options = { maxResponseBytes: MAX_RESPONSE_BYTES, headers };
    sources.push({
      id: "deepseek-api",
      label: "DeepSeek API",
      badge: OFFICIAL_API_BADGE,
      stage: "release",
      async fetchModels(signal) {
        const body = await fetchSourceJson(url, options, signal);
        return parseOpenAiStyleModels(body, "deepseek", "DeepSeek API");
      },
    });
  }

  return sources;
}
