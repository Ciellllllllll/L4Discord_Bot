import { fetchSourceText } from "./fetchSourceJson.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { toTrackedModels } from "./trackedModelList.js";

// API キーを持っていない会社などの、公式資料のページ。API の提供開始より先に名前が載ることがある。
// idPrefix は、その会社のモデル ID の先頭（正規表現）。ほかの会社の名前や普通の文章を拾わないために使う。
type OfficialDocsPage = {
  vendor: string;
  label: string;
  url: string;
  idPrefix: string;
  isInfrequent?: boolean;
};

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const OFFICIAL_DOCS_PAGES: readonly OfficialDocsPage[] = [
  {
    vendor: "moonshotai",
    label: "Moonshot AI 公式資料",
    url: "https://platform.moonshot.ai/docs/llms.txt",
    idPrefix: "kimi-",
  },
  {
    vendor: "deepseek",
    label: "DeepSeek 公式資料",
    url: "https://api-docs.deepseek.com/updates",
    // ページ名には "deepseek-v41-..." のような小数点を省いた書き方があるため、1桁の版だけを読む
    idPrefix: "deepseek-v\\d(?!\\d)",
  },
  {
    vendor: "xai",
    label: "xAI 公式資料",
    url: "https://docs.x.ai/developers/models.md",
    idPrefix: "grok-",
  },
  {
    vendor: "minimax",
    label: "MiniMax 公式資料",
    url: "https://platform.minimax.io/docs/guides/models-intro.md",
    idPrefix: "minimax-",
  },
  {
    vendor: "zai",
    label: "Z.ai 公式資料",
    url: "https://docs.z.ai/guides/overview/pricing.md",
    idPrefix: "glm-",
  },
  {
    vendor: "qwen",
    label: "Qwen 公式資料",
    url: "https://www.alibabacloud.com/help/en/model-studio/models",
    idPrefix: "qwen",
  },
  {
    vendor: "cohere",
    label: "Cohere 公式資料",
    url: "https://docs.cohere.com/docs/models.md",
    idPrefix: "command-",
  },
  {
    vendor: "mistral",
    label: "Mistral 公式資料",
    url: "https://docs.mistral.ai/models",
    idPrefix: "(?:mistral|ministral|magistral|codestral|devstral|voxtral)-",
    isInfrequent: true,
  },
  {
    vendor: "meta",
    label: "Meta 公式資料",
    url: "https://dev.meta.ai/docs/overview",
    idPrefix: "muse-",
    isInfrequent: true,
  },
];

/**
 * 資料の文章から、モデル ID を取り出す。
 * "/kimi-k3-quickstart" や "kimi-k3.md" のような、リンク先のページ名は読まない。
 */
export function parseOfficialDocsModels(
  text: string,
  page: Pick<OfficialDocsPage, "vendor" | "label" | "url" | "idPrefix">,
): TrackedModel[] {
  // 英数字を "." か "-" でつないだ、前後が独立している語だけを ID とみなす
  const idPattern = new RegExp(
    `(?<![\\w./-])${page.idPrefix}[a-z0-9]*(?:[.-][a-z0-9]+)*(?![\\w/-]|\\.\\w)`,
    "gi",
  );
  const ids = (text.match(idPattern) ?? []).filter((id) => (
    /\d/.test(id) && !/\.mdx?$|-(quickstart|update|release|guide)$/i.test(id)
  ));
  return toTrackedModels(
    page.label,
    ids.map((modelId) => ({ vendor: page.vendor, modelId, name: null, url: page.url })),
  );
}

export const officialDocsSources: readonly ModelTrackerSource[] = OFFICIAL_DOCS_PAGES.map(
  (page) => ({
    id: `docs-${page.vendor}`,
    label: page.label,
    badge: "公式資料",
    isInfrequent: page.isInfrequent,
    async fetchModels(signal: AbortSignal) {
      const text = await fetchSourceText(page.url, { maxResponseBytes: MAX_RESPONSE_BYTES }, signal);
      return parseOfficialDocsModels(text, page);
    },
  }),
);
