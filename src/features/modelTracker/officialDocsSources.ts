import { fetchSourceParsed } from "./fetchSourceJson.js";
import { isPlaceholderModelId } from "./modelIdText.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { guessVendorId, OTHER_VENDOR_ID } from "./modelTrackerVendors.js";
import { toTrackedModels } from "./trackedModelList.js";

// API キーを持っていない会社などの、公式資料のページ。API の提供開始より先に名前が載ることがある。
// idPrefix は、その会社のモデル ID の先頭（正規表現）。ほかの会社の名前や普通の文章を拾わないために使う。
type OfficialDocsPage = {
  // 同じ会社の2ページ目以降で指定する。省略すると会社 ID を使う。
  id?: string;
  // 複数の会社のモデルが載るページでは null。モデル名から会社を見分ける。
  vendor: string | null;
  label: string;
  url: string;
  idPrefix: string;
  isInfrequent?: boolean;
};

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const OPENAI_ID_PREFIX = "(?:gpt|sora|codex)-";
const GOOGLE_ID_PREFIX = "(?:gemini|gemma|imagen|veo|lyria|genie)-";
const ANTHROPIC_ID_PREFIX = "claude-";
const CLOUD_ID_PREFIX = "(?:gpt|claude|gemini|grok|muse|llama|ergo|nova|nemotron|mistral|kimi|glm)-";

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
  {
    id: "openai-changelog",
    vendor: "openai",
    label: "OpenAI 更新履歴",
    url: "https://developers.openai.com/api/docs/changelog.md",
    idPrefix: OPENAI_ID_PREFIX,
  },
  {
    id: "openai-models",
    vendor: "openai",
    label: "OpenAI モデル一覧",
    url: "https://developers.openai.com/api/docs/models.md",
    idPrefix: OPENAI_ID_PREFIX,
  },
  {
    id: "openai-codex",
    vendor: "openai",
    label: "Codex のモデル一覧（GitHub）",
    url: "https://raw.githubusercontent.com/openai/codex/main/codex-rs/models-manager/models.json",
    idPrefix: OPENAI_ID_PREFIX,
  },
  {
    id: "openai-deprecations",
    vendor: "openai",
    label: "OpenAI 提供終了の予定",
    url: "https://developers.openai.com/api/docs/deprecations.md",
    idPrefix: OPENAI_ID_PREFIX,
    isInfrequent: true,
  },
  {
    // 約5MBあるため、確認の間隔を長くする
    id: "openai-openapi",
    vendor: "openai",
    label: "OpenAI の API 仕様（GitHub）",
    url: "https://raw.githubusercontent.com/openai/openai-openapi/master/openapi.yaml",
    idPrefix: OPENAI_ID_PREFIX,
    isInfrequent: true,
  },
  {
    id: "anthropic-models",
    vendor: "anthropic",
    label: "Anthropic モデル一覧",
    url: "https://platform.claude.com/docs/en/about-claude/models/overview.md",
    idPrefix: ANTHROPIC_ID_PREFIX,
  },
  {
    id: "anthropic-release-notes",
    vendor: "anthropic",
    label: "Anthropic 更新履歴",
    url: "https://platform.claude.com/docs/en/release-notes/overview.md",
    idPrefix: ANTHROPIC_ID_PREFIX,
  },
  {
    id: "anthropic-deprecations",
    vendor: "anthropic",
    label: "Anthropic 提供終了の予定",
    url: "https://platform.claude.com/docs/en/about-claude/model-deprecations.md",
    idPrefix: ANTHROPIC_ID_PREFIX,
    isInfrequent: true,
  },
  {
    id: "google-changelog",
    vendor: "google",
    label: "Gemini API 更新履歴",
    url: "https://ai.google.dev/gemini-api/docs/changelog.md.txt",
    idPrefix: GOOGLE_ID_PREFIX,
  },
  {
    id: "google-models",
    vendor: "google",
    label: "Gemini API モデル一覧",
    url: "https://ai.google.dev/gemini-api/docs/models.md.txt",
    idPrefix: GOOGLE_ID_PREFIX,
  },
  {
    id: "google-deprecations",
    vendor: "google",
    label: "Gemini API 提供終了の予定",
    url: "https://ai.google.dev/gemini-api/docs/deprecations.md.txt",
    idPrefix: GOOGLE_ID_PREFIX,
    isInfrequent: true,
  },
  {
    id: "google-gemini-cli",
    vendor: "google",
    label: "Gemini CLI のモデル一覧（GitHub）",
    url: "https://raw.githubusercontent.com/google-gemini/gemini-cli/main/packages/core/src/config/models.ts",
    idPrefix: GOOGLE_ID_PREFIX,
  },
  {
    id: "xai-release-notes",
    vendor: "xai",
    label: "xAI 更新履歴",
    url: "https://docs.x.ai/developers/release-notes.md",
    idPrefix: "grok-",
  },
  {
    id: "aws-bedrock",
    vendor: null,
    label: "AWS Bedrock 公式資料",
    url: "https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards.md",
    idPrefix: CLOUD_ID_PREFIX,
  },
  {
    id: "vertex-partners",
    vendor: null,
    label: "Vertex AI 提携モデルの資料",
    url: "https://docs.cloud.google.com/vertex-ai/generative-ai/docs/partner-models/use-partner-models",
    idPrefix: CLOUD_ID_PREFIX,
    isInfrequent: true,
  },
  {
    id: "vertex-release-notes",
    vendor: null,
    label: "Vertex AI 更新履歴",
    url: "https://docs.cloud.google.com/vertex-ai/generative-ai/docs/release-notes",
    idPrefix: CLOUD_ID_PREFIX,
    isInfrequent: true,
  },
];

// モデル ID ではない語の末尾。ページ名（"kimi-k3-quickstart"）と、文章中の表現（"GPT-7-powered"）。
const NON_MODEL_SUFFIX_PATTERN =
  /\.mdx?$|-(quickstart|update|release|guide|powered|level|based|series)$/i;
// 誤検知判定用に切り出す、マッチ箇所の前後文字数。
const DOCS_SNIPPET_RADIUS = 80;

function extractDocsSnippet(text: string, index: number, length: number): string {
  const start = Math.max(0, index - DOCS_SNIPPET_RADIUS);
  const end = Math.min(text.length, index + length + DOCS_SNIPPET_RADIUS);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

/**
 * 資料の文章から、モデル ID を取り出す。
 * "/kimi-k3-quickstart"、"#kimi-k3-models"、"kimi-k3.md" のような、リンク先のページ名は読まない。
 */
export function parseOfficialDocsModels(
  text: string,
  page: Pick<OfficialDocsPage, "vendor" | "label" | "url" | "idPrefix">,
): TrackedModel[] {
  // 英数字を "." か "-" でつないだ、前後が独立している語だけを ID とみなす
  const idPattern = new RegExp(
    `(?<![\\w./#-])${page.idPrefix}[a-z0-9]*(?:[.-][a-z0-9]+)*(?![\\w/-]|\\.\\w)`,
    "gi",
  );
  let matches = [...text.matchAll(idPattern)].filter((match) => {
    const id = match[0]!;
    return /\d/.test(id) && !NON_MODEL_SUFFIX_PATTERN.test(id) && !isPlaceholderModelId(id);
  });
  if (page.vendor === "mistral") {
    // Mistral のページ内アンカー（"codestral-25-08"、"mistral-large-5-27-01"）による重複を除く
    matches = matches.filter((match) => !/-\d{2}-\d{2}$/.test(match[0]!));
  }
  return toTrackedModels(
    page.label,
    matches.map((match) => {
      const modelId = match[0]!;
      return {
        vendor: page.vendor ?? guessVendorId(modelId) ?? OTHER_VENDOR_ID,
        modelId,
        name: null,
        url: page.url,
        decisionContext: extractDocsSnippet(text, match.index ?? 0, modelId.length),
      };
    }),
  );
}

export const officialDocsSources: readonly ModelTrackerSource[] = OFFICIAL_DOCS_PAGES.map(
  (page) => ({
    id: `docs-${page.id ?? page.vendor}`,
    label: page.label,
    badge: "公式資料",
    isInfrequent: page.isInfrequent,
    async fetchModels(signal: AbortSignal) {
      const options = { maxResponseBytes: MAX_RESPONSE_BYTES };
      return fetchSourceParsed(page.url, options, signal, async (response) => (
        parseOfficialDocsModels(await response.text(), page)
      ));
    },
  }),
);
