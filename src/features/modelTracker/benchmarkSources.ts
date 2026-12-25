import { fetchSourceText } from "./fetchSourceJson.js";
import { toModelSlug } from "./modelIdText.js";
import type { ModelTrackerSource } from "./modelTrackerTypes.js";
import { guessVendorId } from "./modelTrackerVendors.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

// GitHub で公開されている、多くの会社のモデルを比べた評価結果。
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
// 同じモデルを、考える量を変えて測った行（"claude-opus-4.6-thinking-16k" など）に付く語。
const REASONING_SUFFIX_PATTERN = /-(thinking(-\d+k)?|(non-)?reasoning)$/;

type Benchmark = {
  id: string;
  label: string;
  // raw.githubusercontent.com での場所（所有者/リポジトリ/ブランチ/パス）
  rawPath: string;
  pageUrl: string;
  parseModelIds: (text: string) => string[];
};

/** Aider の結果（YAML）から、実行コマンドに書かれたモデル ID を取り出す。 */
export function parseAiderModelIds(yaml: string): string[] {
  const matches = yaml.matchAll(/^\s+command: aider .*?--model (\S+)/gm);
  return [...matches].map((match) => match[1]!.split("/").at(-1)!);
}

/** Markdown の表の "Model" 列から、モデル名を取り出す。 */
export function parseMarkdownTableModelIds(markdown: string): string[] {
  const modelIds: string[] = [];
  let modelColumn = -1;
  for (const line of markdown.split(/\r?\n/)) {
    // 表が終わったら、次の表の見出しを探し直す
    if (!line.startsWith("|")) {
      modelColumn = -1;
      continue;
    }

    const cells = line.split("|").map((cell) => cell.trim());
    if (modelColumn < 0) {
      modelColumn = cells.indexOf("Model");
      continue;
    }
    const name = cells[modelColumn];
    if (name && /[a-z]/i.test(name)) {
      modelIds.push(toModelSlug(name).replace(REASONING_SUFFIX_PATTERN, "").replace(/^amazon-/, ""));
    }
  }
  return modelIds;
}

const BENCHMARKS: readonly Benchmark[] = [
  {
    id: "benchmark-aider",
    label: "Aider の評価結果",
    rawPath: "Aider-AI/aider/main/aider/website/_data/polyglot_leaderboard.yml",
    pageUrl: "https://aider.chat/docs/leaderboards/",
    parseModelIds: parseAiderModelIds,
  },
  {
    // Aider の結果は2025年10月から更新が無いため、更新の続いている評価も合わせて読む
    id: "benchmark-nyt-connections",
    label: "NYT Connections 評価",
    rawPath: "lechmazur/nyt-connections/master/README.md",
    pageUrl: "https://github.com/lechmazur/nyt-connections",
    parseModelIds: parseMarkdownTableModelIds,
  },
];

export const benchmarkSources: readonly ModelTrackerSource[] = BENCHMARKS.map((benchmark) => ({
  id: benchmark.id,
  label: benchmark.label,
  badge: "評価サイト",
  isInfrequent: true,
  async fetchModels(signal: AbortSignal) {
    const url = `https://raw.githubusercontent.com/${benchmark.rawPath}`;
    const text = await fetchSourceText(url, { maxResponseBytes: MAX_RESPONSE_BYTES }, signal);
    const entries: SourceModelEntry[] = [];
    for (const modelId of benchmark.parseModelIds(text)) {
      // 会社を見分けられない名前は、会社名のある情報源と別のモデルとして二重に通知されるため読まない
      const vendor = guessVendorId(modelId);
      if (vendor) {
        entries.push({ vendor, modelId, name: null, url: benchmark.pageUrl });
      }
    }
    return toTrackedModels(benchmark.label, entries);
  },
}));
