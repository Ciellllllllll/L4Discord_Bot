import { fetchSourceParsed } from "./fetchSourceJson.js";
import { extractQuotedModelIds } from "./modelIdText.js";
import type { ModelTrackerSource } from "./modelTrackerTypes.js";
import { guessVendorId } from "./modelTrackerVendors.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

// クラウドの SDK や AI エディタなど、対応するモデルの一覧をソースコードに持つ公開ソフト。
// 新しいモデルへの対応が、発表の前後に入る。raw.githubusercontent.com は GitHub API の回数制限を受けない。
type DefinitionRepository = {
  id: string;
  label: string;
  repository: string;
  branch: string;
  paths: readonly string[];
  // ファイルの中身からモデル ID を取り出す方法。省略すると、引用符で囲まれた ID を読む。
  extractModelIds?: (text: string) => string[];
};

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/**
 * AWS の SDK の説明文から、モデル名を読む（"Claude Opus 4.1" → "claude-opus-4.1"）。
 * この SDK はモデル ID の一覧を持たず、説明文の中に製品名だけが出てくる。
 */
export function extractBotocoreModelIds(text: string): string[] {
  const matches = text.matchAll(/\b(Claude|Nova|Ergo)((?: [A-Z][a-z]+)?) (\d+(?:\.\d+)?)\b/g);
  const modelIds = [...matches].map(([name]) => name.toLowerCase().replaceAll(" ", "-"));
  return [...new Set(modelIds)];
}

/** Zed のソースは、ファイルの後半のテストに架空のモデル名があるため、その手前までを読む。 */
export function extractZedModelIds(text: string): string[] {
  const testIndex = text.indexOf("#[cfg(test)]");
  return extractQuotedModelIds(testIndex < 0 ? text : text.slice(0, testIndex));
}

const DEFINITION_REPOSITORIES: readonly DefinitionRepository[] = [
  {
    id: "definitions-botocore",
    label: "AWS SDK（botocore）",
    repository: "boto/botocore",
    branch: "develop",
    paths: [
      "botocore/data/bedrock/2023-04-20/service-2.json",
      "botocore/data/bedrock-runtime/2023-09-30/service-2.json",
    ],
    extractModelIds: extractBotocoreModelIds,
  },
  {
    id: "definitions-tiktoken",
    label: "OpenAI tiktoken",
    repository: "openai/tiktoken",
    branch: "main",
    paths: ["tiktoken/model.py"],
  },
  {
    id: "definitions-google-genai",
    label: "Google Gen AI SDK",
    repository: "googleapis/js-genai",
    branch: "main",
    paths: ["README.md", "src/types.ts"],
  },
  {
    id: "definitions-xai-sdk",
    label: "xAI SDK",
    repository: "xai-org/xai-sdk-python",
    branch: "main",
    paths: ["src/xai_sdk/types/model.py"],
  },
  {
    id: "definitions-zed",
    label: "Zed",
    repository: "zed-industries/zed",
    branch: "main",
    paths: [
      "crates/anthropic/src/anthropic.rs",
      "crates/open_ai/src/open_ai.rs",
      "crates/google_ai/src/google_ai.rs",
      "crates/x_ai/src/x_ai.rs",
      "crates/deepseek/src/deepseek.rs",
      "crates/mistral/src/mistral.rs",
      "crates/bedrock/src/models.rs",
    ],
    extractModelIds: extractZedModelIds,
  },
  {
    id: "definitions-roo-code",
    label: "Roo Code",
    repository: "RooCodeInc/Roo-Code",
    branch: "main",
    paths: [
      "packages/types/src/providers/anthropic.ts",
      "packages/types/src/providers/openai.ts",
      "packages/types/src/providers/openai-codex.ts",
      "packages/types/src/providers/gemini.ts",
      "packages/types/src/providers/xai.ts",
      "packages/types/src/providers/bedrock.ts",
    ],
  },
  {
    id: "definitions-cline",
    label: "Cline",
    repository: "cline/cline",
    branch: "main",
    paths: [
      "apps/vscode/src/shared/cline/recommended-models.ts",
      "sdk/packages/llms/src/catalog/model-id-aliases.ts",
    ],
  },
  {
    id: "definitions-vercel-ai",
    label: "Vercel AI SDK",
    repository: "vercel/ai",
    branch: "main",
    paths: [
      "packages/openai/src/openai-model-catalog.ts",
      "packages/anthropic/src/anthropic-model-catalog.ts",
      "packages/google/src/google-model-catalog.ts",
      "packages/xai/src/xai-model-catalog.ts",
      "packages/deepseek/src/deepseek-model-catalog.ts",
      "packages/amazon-bedrock/src/amazon-bedrock-model-catalog.ts",
      "packages/gateway/src/gateway-model-catalog.ts",
    ],
  },
];

function createDefinitionSource(definition: DefinitionRepository): ModelTrackerSource {
  const { repository, branch, paths, extractModelIds = extractQuotedModelIds } = definition;
  return {
    id: definition.id,
    label: `${definition.label} の定義ファイル（GitHub）`,
    badge: "対応ソフト",
    isInfrequent: true,
    async fetchModels(signal) {
      const entries: SourceModelEntry[] = [];
      for (const path of paths) {
        const rawUrl = `https://raw.githubusercontent.com/${repository}/${branch}/${path}`;
        const pageUrl = `https://github.com/${repository}/blob/${branch}/${path}`;
        const options = { maxResponseBytes: MAX_RESPONSE_BYTES };
        const modelIds = await fetchSourceParsed(rawUrl, options, signal, async (response) =>
          extractModelIds(await response.text()),
        );
        for (const modelId of modelIds) {
          // 会社を見分けられない名前は、会社名のある情報源と二重に通知されるため読まない
          const vendor = guessVendorId(modelId);
          if (vendor) {
            entries.push({ vendor, modelId, name: null, url: pageUrl });
          }
        }
      }
      return toTrackedModels(definition.label, entries);
    },
  };
}

export const modelDefinitionSources: readonly ModelTrackerSource[] =
  DEFINITION_REPOSITORIES.map(createDefinitionSource);
