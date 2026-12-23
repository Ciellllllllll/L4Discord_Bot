import { fetchSourceText } from "./fetchSourceJson.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

// 公式 SDK のソースファイル。Anthropic の messages.ts は数百KBあるため、上限は余裕を持たせる。
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

// 公式 SDK の中で、モデル ID を並べた型が書かれているファイル。
// SDK は新モデルの発表と同時か少し前に更新されることがあり、公式発表より早く気付ける場合がある。
// raw.githubusercontent.com は無料・キー不要で、GitHub API の回数制限も受けない。
const SDK_MODEL_FILES = [
  {
    vendor: "openai",
    rawUrl: "https://raw.githubusercontent.com/openai/openai-node/main/src/resources/shared.ts",
    pageUrl: "https://github.com/openai/openai-node/blob/main/src/resources/shared.ts",
    typeName: "ChatModel",
  },
  {
    vendor: "anthropic",
    rawUrl: "https://raw.githubusercontent.com/anthropics/anthropic-sdk-typescript/main/src/resources/messages/messages.ts",
    pageUrl: "https://github.com/anthropics/anthropic-sdk-typescript/blob/main/src/resources/messages/messages.ts",
    typeName: "Model",
  },
] as const;

/**
 * TypeScript のソースから `export type 型名 = | 'a' | 'b' ...;` の文字列を取り出す。
 * 型が見つからないときは、ファイルの構成が変わったとみなして取得失敗にする（ログで気付けるように）。
 */
export function extractTypeUnionLiterals(source: string, typeName: string): string[] {
  const start = source.indexOf(`export type ${typeName} =`);
  if (start < 0) {
    throw new Error(`type ${typeName} was not found in SDK source`);
  }
  const end = source.indexOf(";", start);
  const declaration = source.slice(start, end < 0 ? undefined : end);
  return [...declaration.matchAll(/'([^']+)'/g)].map((match) => match[1]!);
}

export const githubSdkSource: ModelTrackerSource = {
  id: "github-sdk",
  label: "公式SDK（GitHub）",
  async fetchModels(signal): Promise<TrackedModel[]> {
    const entries: SourceModelEntry[] = [];
    for (const file of SDK_MODEL_FILES) {
      const source = await fetchSourceText(file.rawUrl, { maxResponseBytes: MAX_RESPONSE_BYTES }, signal);
      for (const modelId of extractTypeUnionLiterals(source, file.typeName)) {
        entries.push({ vendor: file.vendor, modelId, name: null, url: file.pageUrl });
      }
    }
    return toTrackedModels("GitHub SDK", entries);
  },
};
