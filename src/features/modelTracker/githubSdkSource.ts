import { fetchSourceParsed } from "./fetchSourceJson.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

// 公式 SDK のソースファイル。Anthropic の messages.ts は数百KBあるため、上限は余裕を持たせる。
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

// 公式 SDK の中で、モデル ID を並べた型が書かれているファイル。
// SDK は新モデルの発表と同時か少し前に更新されることがあり、公式発表より早く気付ける場合がある。
// raw.githubusercontent.com は無料・キー不要で、GitHub API の回数制限も受けない。
// repository は "所有者/リポジトリ名"、path は main ブランチ上のファイルの場所。
const SDK_MODEL_FILES = [
  {
    vendor: "openai",
    repository: "openai/openai-node",
    path: "src/resources/shared.ts",
    typeName: "ChatModel",
  },
  {
    vendor: "anthropic",
    repository: "anthropics/anthropic-sdk-typescript",
    path: "src/resources/messages/messages.ts",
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
  // "  | 'claude-opus-5-6'" の形の行だけを読む。コメント中の ' を、モデル ID と取り違えないため
  return [...declaration.matchAll(/^\s*\|\s*'([^']+)'/gm)].map((match) => match[1]!);
}

export const githubSdkSource: ModelTrackerSource = {
  id: "github-sdk",
  label: "GitHub",
  badge: "公式SDK",
  async fetchModels(signal): Promise<TrackedModel[]> {
    const entries: SourceModelEntry[] = [];
    for (const file of SDK_MODEL_FILES) {
      const rawUrl = `https://raw.githubusercontent.com/${file.repository}/main/${file.path}`;
      const pageUrl = `https://github.com/${file.repository}/blob/main/${file.path}`;
      const options = { maxResponseBytes: MAX_RESPONSE_BYTES };
      const modelIds = await fetchSourceParsed(rawUrl, options, signal, async (response) =>
        extractTypeUnionLiterals(await response.text(), file.typeName),
      );
      for (const modelId of modelIds) {
        entries.push({ vendor: file.vendor, modelId, name: null, url: pageUrl });
      }
    }
    return toTrackedModels("GitHub SDK", entries);
  },
};
