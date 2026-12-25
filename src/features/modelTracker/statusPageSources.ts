import { fetchSourceJson } from "./fetchSourceJson.js";
import { toModelSlug } from "./modelIdText.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { toTrackedModels } from "./trackedModelList.js";

// 各社の稼働状況ページ。監視対象の一覧に、新しい製品やモデルの名前が増えることがある。
// DeepSeek と xAI の稼働状況ページは、一覧を JSON で公開していない（404 と 403）ため入れていない。
type StatusPage = {
  id: string;
  vendor: string;
  label: string;
  origin: string;
};

const MAX_RESPONSE_BYTES = 1024 * 1024;

const STATUS_PAGES: readonly StatusPage[] = [
  {
    id: "status-openai",
    vendor: "openai",
    label: "OpenAI 稼働状況",
    origin: "https://status.openai.com",
  },
  {
    // status.anthropic.com は、ここへ転送される
    id: "status-anthropic",
    vendor: "anthropic",
    label: "Claude 稼働状況",
    origin: "https://status.claude.com",
  },
  {
    id: "status-mistral",
    vendor: "mistral",
    label: "Mistral AI 稼働状況",
    origin: "https://status.mistral.ai",
  },
  {
    id: "status-cohere",
    vendor: "cohere",
    label: "Cohere 稼働状況",
    origin: "https://status.cohere.com",
  },
];

/**
 * 稼働状況ページの監視対象（{ components: [{ name }] }）を、追跡用の一覧に変換する。
 * "Login" や "Ads API" のような、モデルではない項目が多いため、版番号などの数字を含む名前だけを読む。
 */
export function parseStatusComponents(
  body: unknown,
  page: Pick<StatusPage, "vendor" | "label" | "origin">,
): TrackedModel[] {
  const components = (body as { components?: unknown } | null)?.components;
  if (!Array.isArray(components) || components.length === 0) {
    throw new Error(`${page.label} has no components`);
  }

  // 他の情報源の ID と照合できるように、名前を ID の形にそろえる（"Sora 3" → "sora-3"）。
  // そろえるときに "(v2)" のような補足が消えるので、数字があるかは、そろえた後の形で調べる
  const matchedComponents = (components as { name?: unknown }[])
    .map(({ name }) => name)
    .filter((name): name is string => typeof name === "string")
    .map((componentName) => ({ componentName, modelId: toModelSlug(componentName) }))
    .filter(({ modelId }) => /\d/.test(modelId));
  // モデルの名前が1つも無いページは普通にあるので、空の一覧も正常な結果として返す
  if (matchedComponents.length === 0) {
    return [];
  }
  return toTrackedModels(
    page.label,
    matchedComponents.map(({ componentName, modelId }) => ({
      vendor: page.vendor,
      modelId,
      name: null,
      url: page.origin,
      decisionContext: componentName,
    })),
  );
}

export const statusPageSources: readonly ModelTrackerSource[] = STATUS_PAGES.map((page) => ({
  id: page.id,
  label: page.label,
  badge: "稼働状況ページ",
  isInfrequent: true,
  async fetchModels(signal: AbortSignal) {
    const options = { maxResponseBytes: MAX_RESPONSE_BYTES };
    const body = await fetchSourceJson(`${page.origin}/api/v2/components.json`, options, signal);
    return parseStatusComponents(body, page);
  },
}));
