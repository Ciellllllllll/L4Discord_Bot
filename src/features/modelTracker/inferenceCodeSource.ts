import type { AppConfig } from "../../core/config.js";
import { fetchSourceJson } from "./fetchSourceJson.js";
import { huggingFaceSource } from "./huggingFaceSource.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { guessVendorId, modelKey, OTHER_VENDOR_ID } from "./modelTrackerVendors.js";
import { officialDocsSources } from "./officialDocsSources.js";
import { openRouterSource } from "./openRouterSource.js";

// モデルを動かすための公開ソフト。重みを公開する会社のモデルは、発表前に対応コードが届くことがある。
const REPOSITORIES = [
  "huggingface/transformers",
  "vllm-project/vllm",
  "sgl-project/sglang",
  "ggml-org/llama.cpp",
];

// 対応コードの題名から版番号を読むモデルの系列。
const MODEL_FAMILIES = [
  "qwen",
  "deepseek",
  "glm",
  "kimi",
  "minimax",
  "mistral",
  "nemotron",
  "gemma",
  "muse",
];

// 4つの合計で1日に数百件届く。1分ごとの確認では、直近の50件で足りる。
const RECENT_PULL_LIMIT = 50;
export const INFERENCE_CODE_SOURCE_ID = "inference-code";
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export type InferenceCodeSourceConfig = Pick<AppConfig, "GITHUB_API_TOKEN">;

type PullRequest = {
  title: string;
  html_url: string;
};

// 同じ版の中で製品を分ける名前。"Nemotron 3.5" の公開後に出る "Nemotron 3.5 Super" を見分けるために使う。
const PRODUCT_NAMES = [
  "max",
  "plus",
  "pro",
  "flash",
  "lightning",
  "ultra",
  "super",
  "nano",
  "bolt",
  "large",
  "medium",
  "small",
  "omni",
  "glimmer",
  "spark",
  "ember",
  "wonder",
];

type ModelMention = {
  version: number;
  product: string | null;
};

/**
 * 文章から、系列名に続く版番号と製品名を読む
 * （"Muse Glimmer 1.5" → 1.5 と glimmer、"kimi_k25" → 2.5、"Nemotron 3.5 Super" → 3.5 と super）。
 * "MiniMax FP8" や "Mistral-Large-4-1T" の、精度やサイズの数字は版として読まない。
 */
function readMentions(text: string, family: string): ModelMention[] {
  const products = PRODUCT_NAMES.join("|");
  const pattern = new RegExp(
    [
      `(?<![a-z])${family}`,
      // 版の前に入る単語（"Glimmer"、"Large" など）は、区切りのあるものを2つまで許す
      `(?<before>(?:[\\s_-]+(?:${products}|[a-z]{4,})(?=[\\s_-])){0,2})`,
      "[\\s_-]*[vkm]?(?<major>\\d)(?:[.-]?(?<minor>\\d)(?!t\\b))?",
      "(?![\\d.]*\\d|[a-z]*b\\b)",
      // "FlashAttention" は計算方法の名前なので、製品名の Flash とは区別する
      `(?:[\\s_-]+(?<after>${products})\\b(?![\\s_-]*attention))?`,
    ].join(""),
    "gi",
  );

  return [...text.matchAll(pattern)].map((match) => {
    const { before, major, minor, after } = match.groups!;
    const wordsBefore = before!.toLowerCase().split(/[\s_-]+/);
    const product = after?.toLowerCase()
      ?? PRODUCT_NAMES.find((name) => wordsBefore.includes(name));
    return { version: Number(`${major}.${minor ?? 0}`), product: product ?? null };
  });
}

/**
 * 題名に出てくるモデルのうち、提供中のどれよりも新しいものだけを、未発表の候補として返す。
 * 製品名が付いていれば、系列の最新版と同じ版でも、その製品がまだ無ければ候補にする。
 */
export function findUnreleasedModels(
  pullRequests: readonly PullRequest[],
  releasedNames: readonly string[],
): TrackedModel[] {
  const models = new Map<string, TrackedModel>();
  for (const family of MODEL_FAMILIES) {
    const vendor = guessVendorId(family) ?? OTHER_VENDOR_ID;
    const released = releasedNames.flatMap((name) => readMentions(name, family));
    const newestInFamily = Math.max(0, ...released.map(({ version }) => version));

    for (const { title, html_url: url } of pullRequests) {
      for (const { version, product } of readMentions(title, family)) {
        const isNewProduct = product !== null
          && version === newestInFamily
          && !released.some((item) => item.product === product && item.version === version);
        if (version <= newestInFamily && !isNewProduct) {
          continue;
        }

        const modelId = [family, version, product].filter((part) => part !== null).join("-");
        const key = modelKey(vendor, modelId);
        if (!models.has(key)) {
          models.set(key, { key, vendor, modelId, name: null, url });
        }
      }
    }
  }
  return [...models.values()];
}

/**
 * 対応コードから見つけた候補（"qwen-4"）が、公開されたモデル（"qwen4-max"）を指しているか。
 * 候補に製品名があれば（"nemotron-3.5-super"）、製品名も同じときだけ一致とする。
 */
export function isReleaseOfCandidate(candidateId: string, releasedId: string): boolean {
  return MODEL_FAMILIES.some((family) => {
    const [candidate] = readMentions(candidateId, family);
    if (!candidate) {
      return false;
    }
    return readMentions(releasedId, family).some(({ version, product }) => (
      version === candidate.version
      && (candidate.product === null || candidate.product === product)
    ));
  });
}

/** 提供中のモデル名を集める。読めない場所があっても、読めた分だけで照合する。 */
async function fetchReleasedNames(
  sources: readonly ModelTrackerSource[],
  signal: AbortSignal,
): Promise<string[]> {
  const results = await Promise.allSettled(sources.map((source) => source.fetchModels(signal)));
  return results
    .flatMap((result) => (result.status === "fulfilled" ? result.value : []))
    .flatMap(({ modelId, name }) => [modelId, name ?? ""]);
}

/** 公開ソフトに届いた対応コードから、未発表のモデルを探す情報源を作る。 */
export function createInferenceCodeSource(config: InferenceCodeSourceConfig): ModelTrackerSource {
  // 検索 API は、トークンが無くても1分に10回まで使える
  const url = new URL("https://api.github.com/search/issues");
  const repositoryQuery = REPOSITORIES.map((repository) => `repo:${repository}`).join(" ");
  url.searchParams.set("q", `is:pr ${repositoryQuery}`);
  url.searchParams.set("sort", "created");
  url.searchParams.set("order", "desc");
  url.searchParams.set("per_page", String(RECENT_PULL_LIMIT));

  const headers: Record<string, string> = { accept: "application/vnd.github+json" };
  if (config.GITHUB_API_TOKEN) {
    headers.authorization = `Bearer ${config.GITHUB_API_TOKEN}`;
  }

  return {
    id: INFERENCE_CODE_SOURCE_ID,
    label: "推論ソフトの対応コード（GitHub）",
    badge: "LEAK候補",
    stage: "leak",
    async fetchModels(signal) {
      const options = { maxResponseBytes: MAX_RESPONSE_BYTES, headers };
      const [body, releasedModels] = await Promise.all([
        fetchSourceJson(url.href, options, signal) as Promise<{ items?: PullRequest[] }>,
        openRouterSource.fetchModels(signal),
      ]);
      if (!body.items?.length) {
        throw new Error("GitHub pull request search returned no items");
      }

      // 未発表の候補が無いのは普通のことなので、空の一覧も正常な結果として返す
      const releasedNames = releasedModels.flatMap(({ modelId, name }) => [modelId, name ?? ""]);
      const candidates = findUnreleasedModels(body.items, releasedNames);
      if (candidates.length === 0) {
        return [];
      }

      // OpenRouter に載らない公開済みのモデルを除く。通信を抑えるため、候補があるときだけ照合する
      const otherSources = [huggingFaceSource, ...officialDocsSources];
      releasedNames.push(...(await fetchReleasedNames(otherSources, signal)));
      return findUnreleasedModels(body.items, releasedNames);
    },
  };
}
