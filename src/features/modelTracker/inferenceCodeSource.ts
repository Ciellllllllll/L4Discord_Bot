import type { AppConfig } from "../../core/config.js";
import { fetchSourceJson } from "./fetchSourceJson.js";
import { createHuggingFaceSources } from "./huggingFaceSource.js";
import type { ModelTrackerSource, SharedSourceModels, TrackedModel } from "./modelTrackerTypes.js";
import { guessVendorId, modelKey, OTHER_VENDOR_ID } from "./modelTrackerVendors.js";
import { officialDocsSources } from "./officialDocsSources.js";
import { openRouterSource } from "./openRouterSource.js";
import { mergeDecisionContext } from "./trackedModelList.js";

// モデルを動かす・呼び出すための公開ソフト。発表前のモデルの対応コードが届くことがある。
const REPOSITORIES = [
  "huggingface/transformers",
  "vllm-project/vllm",
  "sgl-project/sglang",
  "ggml-org/llama.cpp",
  "huggingface/diffusers",
  "ml-explore/mlx-lm",
  "NVIDIA/TensorRT-LLM",
  "ollama/ollama",
  "unslothai/unsloth",
  "vllm-project/recipes",
  // ここから下は、各社の API を呼び出すソフトと料金表。重みを公開しないモデルの名前も届く
  "BerriAI/litellm",
  "anomalyco/models.dev",
  "anomalyco/opencode",
  "vercel/ai",
  "cline/cline",
  "continuedev/continue",
  "langchain-ai/langchain",
  "pydantic/genai-prices",
  "simonw/llm-prices",
  "openai/codex",
  "google-gemini/gemini-cli",
  "Aider-AI/aider",
];

// 対応コードの題名から版番号を読むモデルの系列。
export const MODEL_FAMILIES = [
  "qwen",
  "deepseek",
  "glm",
  "kimi",
  "minimax",
  "mistral",
  "nemotron",
  "gemma",
  "muse",
  "ergo",
  "claude",
  "gpt",
  "gemini",
  "grok",
];

// 合計で1日に2千件ほど届く。1分ごとの確認では、直近の100件（検索 API の上限）で足りる。
const RECENT_PULL_LIMIT = 100;
export const INFERENCE_CODE_SOURCE_ID = "inference-code";
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export type InferenceCodeSourceConfig = Pick<AppConfig, "GITHUB_API_TOKEN">;

export type PullRequest = {
  title: string;
  html_url: string;
  // 推論リポジトリのファイル追加など、title だけでは足りないときの誤検知判定用文脈。
  context?: string;
};

// 同じ版の中で製品を分ける名前。"Nemotron 3.5" の公開後に出る "Nemotron 3.5 Super" を見分けるために使う。
export const PRODUCT_NAMES = [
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
  // Claude の製品名
  "opus",
  "sonnet",
  "haiku",
  "fable",
  "mythos",
  // GPT の製品名
  "astra",
  "sol",
  "luna",
  "terra",
];

// 版の前に入ると、系列の本体とは別に版を数えるモデルになる、用途の名前（"muse-image-2.0"）。
// "ocr"、"tts"、"asr" のような3文字以下の語は、readMentions がもともと版の前の語として読まない。
const PURPOSE_NAMES = [
  "image",
  "video",
  "music",
  "voice",
  "audio",
  "speech",
  "vision",
  "embed",
  "embedding",
  "code",
  "tokenizer",
  "issue",
  "error",
];

type ModelMention = {
  version: number;
  product: string | null;
};

const MENTION_PATTERN_CACHE = new Map<string, RegExp>();

/** 系列ごとの版番号読み取り用正規表現を返す。繰り返し使うため1回だけ組み立てる。 */
function getMentionPattern(family: string): RegExp {
  const cached = MENTION_PATTERN_CACHE.get(family);
  if (cached) {
    return cached;
  }

  const products = PRODUCT_NAMES.join("|");
  // 数字のすぐ後ろに続くと、量子化の細かさ（"8bit"、"4-bit"）を表す語
  const bitUnit = "[\\s_-]?bits?(?![a-z])";
  // 数字のすぐ後ろに続くと、文字量（"64k"）、時間・期間（"90s"、"8-hour"、"7-day"、"7d"）、倍率・割合・"5xx" を表す語
  const amountUnit =
    "(?:(?:[\\s-]?(?:ms|seconds?|mins?|minutes?|hours?|days?|weeks?)|xx|[kshmdx])(?![a-z])|%)";
  const pattern = new RegExp(
    [
      `(?<![a-z])${family}`,
      // 版の前に入る単語（"Glimmer"、"Large" など）は、区切りのあるものを2つまで許す
      `(?<before>(?:[\\s_-]+(?:${products}|[a-z]{4,})(?=[\\s_-])){0,2})`,
      `(?<prefix>[\\s_-]*[vkm]?)(?<major>\\d)(?:(?<sep>[.-])?(?<minor>\\d)(?!t\\b|${bitUnit}|${amountUnit}))?`,
      `(?![\\d.]*\\d|[a-z]*b\\b|${bitUnit}|${amountUnit}|[\\s_-]*tekken\\b)`,
      // "FlashAttention" は計算方法の名前なので、製品名の Flash とは区別する
      `(?:[\\s_-]+(?<after>${products})\\b(?![\\s_-]*attention))?`,
    ].join(""),
    "gi",
  );
  MENTION_PATTERN_CACHE.set(family, pattern);
  return pattern;
}

// "Limit Gemini 8 tools" のように、空白区切りの単なる1桁の後ろに続くと数量を表す複数形の名詞。
const COUNTABLE_PLURAL_NOUN_PATTERN =
  /^\s+(?:tokens|tools|lines|retries|shots|gpus?|layers|experts|files|models|issues|agents|requests|nodes?|prs?|times)(?![a-z])/i;

/**
 * 文章から、系列名に続く版番号と製品名を読む
 * （"Muse Glimmer 1.5" → 1.5 と glimmer、"kimi_k25" → 2.5、"Nemotron 3.5 Super" → 3.5 と super）。
 * "MiniMax FP8"、"Mistral-Large-4-1T"、"gemma-4-8bit" の、精度やサイズの数字は版として読まない。
 * "Gemini max output 64k"、"Claude 8h cache"、"Grok 7x faster" の、文字量・時間・倍率・割合も同じ。
 * "muse-image-2.0" のような、用途別のモデルの版も、本体の版ではないので読まない。
 */
function readMentions(text: string, family: string): ModelMention[] {
  const pattern = getMentionPattern(family);

  return [...text.matchAll(pattern)].flatMap((match) => {
    const { before, prefix, major, sep, minor, after } = match.groups!;
    const wordsBefore = before!.toLowerCase().split(/[\s_-]+/).filter(Boolean);
    if (PURPOSE_NAMES.some((name) => wordsBefore.includes(name))) {
      return [];
    }
    // 区切り（"." "-"）の無い2桁（"kimi_k25"、"gpt54"）は、系列名や v/k/m に直結するときだけ版とみなす。
    // "Fix Claude error 99" や "Gemini timeout 90" のような数値を取り違えないため
    if (minor && !sep && (wordsBefore.length > 0 || /^\s+$/.test(prefix!))) {
      return [];
    }
    // "Limit Gemini 8 tools" のように、空白だけで続く1桁＋複数形名詞は数量として除外する。
    // "Add Qwen4 model" や "Add DeepSeek-V5 tool parser" は残す
    const restText = text.slice(match.index! + match[0].length);
    if (
      !minor
      && wordsBefore.length === 0
      && /^\s+$/.test(prefix!)
      && COUNTABLE_PLURAL_NOUN_PATTERN.test(restText)
    ) {
      return [];
    }

    const product = after?.toLowerCase()
      ?? PRODUCT_NAMES.find((name) => wordsBefore.includes(name));
    return [{ version: Number(`${major}.${minor ?? 0}`), product: product ?? null }];
  });
}

/**
 * 題名に出てくるモデルのうち、提供中のどれよりも新しいものだけを、未発表の候補として返す。
 * 製品名が付いていれば、系列の最新版より新しくなくても、次のどちらかなら候補にする。
 * - 同じ製品の公開済みの最新版より新しい（"Opus 5.6" と "Fable 5.2" の公開後に出る "Fable 5.3"）
 * - その製品がまだ1つも公開されておらず、系列の最新版と同じ版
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

    for (const { title, html_url: url, context } of pullRequests) {
      const decisionContext = context ?? title;
      for (const { version, product } of readMentions(title, family)) {
        // 製品名があるときだけ、同じ製品の公開済みの版と比べる
        const productVersions = released
          .filter((item) => product !== null && item.product === product)
          .map((item) => item.version);
        const isNewProduct = product !== null
          && productVersions.length === 0
          && version === newestInFamily;
        const isNewProductVersion = productVersions.length > 0
          && version > Math.max(...productVersions);
        if (version <= newestInFamily && !isNewProduct && !isNewProductVersion) {
          continue;
        }

        const modelId = [family, version, product].filter((part) => part !== null).join("-");
        const key = modelKey(vendor, modelId);
        const existing = models.get(key);
        if (!existing) {
          models.set(key, { key, vendor, modelId, name: null, url, decisionContext });
        } else {
          const mergedContext = mergeDecisionContext(existing.decisionContext, decisionContext);
          if (mergedContext !== existing.decisionContext) {
            models.set(key, { ...existing, decisionContext: mergedContext });
          }
        }
      }
    }
  }
  return [...models.values()];
}

/**
 * 対応コードから見つけた候補（"qwen-4"）を、公開されたモデル（"qwen4-max"）と照合する関数を作る。
 * 候補の系列と版を1回だけ読み、照合時は一致した系列だけを調べる。
 * 版番号を読めない名前（コードネームの "flint" など）は null を返す。
 */
export function createCandidateReleaseMatcher(
  candidateId: string,
): ((releasedId: string) => boolean) | null {
  const parsedCandidates: { family: string; candidate: ModelMention }[] = [];
  for (const family of MODEL_FAMILIES) {
    const [candidate] = readMentions(candidateId, family);
    if (candidate) {
      parsedCandidates.push({ family, candidate });
    }
  }
  if (parsedCandidates.length === 0) {
    return null;
  }

  return (releasedId: string) => parsedCandidates.some(({ family, candidate }) => (
    readMentions(releasedId, family).some(({ version, product }) => (
      version === candidate.version
      && (candidate.product === null || candidate.product === product)
    ))
  ));
}

// 補助として読む公式資料1件ごとの待ち時間の上限。1ページが遅くても全体の20秒を使い切らないようにする。
const OFFICIAL_DOCS_TIMEOUT_MS = 5_000;

/**
 * signal が中断されたら待つのをやめる Promise を返す。
 * 中断しても元の通信は止めない（同じ取得を共有しているほかの情報源の結果を壊さないため）。
 */
function stopWaitingOnAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason);
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * OpenRouter に載らない公開済みのモデル名を、公式リポジトリと公式資料から集める。
 * 欠けた一覧で照合すると、公開済みのモデルを LEAK として知らせてしまうため、
 * 時間切れと公式リポジトリの失敗はエラーにして、次の確認に回す。
 * 公式資料は補助なので、ページの構成が変わったり応答が遅かったりしても、読めた分だけで照合する。
 * repositorySources には、照合に使う公式リポジトリの情報源を渡す。
 * sharedModels を渡すと、同じ確認で取得済みの一覧は通信し直さずに使う。
 */
async function fetchOfficialReleasedNames(
  repositorySources: readonly ModelTrackerSource[],
  signal: AbortSignal,
  docsTimeoutMs = OFFICIAL_DOCS_TIMEOUT_MS,
  sharedModels?: SharedSourceModels,
): Promise<string[]> {
  // 毎分呼ばれるため、応答が大きい資料（isInfrequent。約5MBの openapi.yaml など）は読まない
  const docsSources = officialDocsSources.filter((source) => !source.isInfrequent);
  const docsController = new AbortController();
  const abortDocs = () => docsController.abort(signal.reason);
  if (signal.aborted) {
    abortDocs();
  } else {
    signal.addEventListener("abort", abortDocs, { once: true });
  }
  const docsTimer = setTimeout(() => docsController.abort(), docsTimeoutMs);

  let repositoryResults: PromiseSettledResult<TrackedModel[]>[];
  let docsResults: PromiseSettledResult<TrackedModel[]>[];
  try {
    [repositoryResults, docsResults] = await Promise.all([
      Promise.allSettled(repositorySources.map((source) => (
        sharedModels
          ? sharedModels.get(source.id, () => source.fetchModels(signal))
          : source.fetchModels(signal)
      ))),
      Promise.allSettled(docsSources.map((source) => stopWaitingOnAbort(
        sharedModels
          ? sharedModels.get(source.id, () => source.fetchModels(docsController.signal))
          : source.fetchModels(docsController.signal),
        docsController.signal,
      ))),
    ]);
  } finally {
    clearTimeout(docsTimer);
    signal.removeEventListener("abort", abortDocs);
  }

  signal.throwIfAborted();
  const failedRepository = repositoryResults.find((result) => result.status === "rejected");
  if (failedRepository) {
    throw failedRepository.reason;
  }

  return [...repositoryResults, ...docsResults]
    .flatMap((result) => (result.status === "fulfilled" ? result.value : []))
    .flatMap(({ modelId, name }) => [modelId, name ?? ""]);
}

/** OpenRouter に載っている、公開済みのモデルの ID と表示名を集める。 */
async function fetchOpenRouterNames(
  signal: AbortSignal,
  sharedModels?: SharedSourceModels,
): Promise<string[]> {
  const models = sharedModels
    ? await sharedModels.get(openRouterSource.id, () => openRouterSource.fetchModels(signal))
    : await openRouterSource.fetchModels(signal);
  return models.flatMap(({ modelId, name }) => [modelId, name ?? ""]);
}

/**
 * OpenRouter・公式リポジトリの全グループ・公式資料から、公開済みのモデル名を集める。
 * 約50の組織を調べるため、間隔を長くする情報源（推論ソフトのファイル名の確認）だけで使う。
 * グループごとに並列で取得し、確認全体の時間の上限に収める。
 * sharedModels を渡すと、同じ確認で取得済みの一覧は通信し直さずに使う。
 */
export async function fetchAllReleasedNames(
  signal: AbortSignal,
  sharedModels?: SharedSourceModels,
): Promise<string[]> {
  const nameLists = await Promise.all([
    fetchOpenRouterNames(signal, sharedModels),
    fetchOfficialReleasedNames(
      createHuggingFaceSources(),
      signal,
      OFFICIAL_DOCS_TIMEOUT_MS,
      sharedModels,
    ),
  ]);
  return nameLists.flat();
}

/**
 * 題名に出てくるモデルから、どの公開済みの一覧にも載っていないものだけを返す。
 * まず OpenRouter と照合し、候補が残ったときだけ、通信の多い公式リポジトリと公式資料も調べる。
 */
export async function fetchUnreleasedModels(
  pullRequests: readonly PullRequest[],
  signal: AbortSignal,
  docsTimeoutMs = OFFICIAL_DOCS_TIMEOUT_MS,
): Promise<TrackedModel[]> {
  const releasedNames = await fetchOpenRouterNames(signal);

  // 未発表の候補が無いのは普通のことなので、空の一覧も正常な結果として返す
  if (findUnreleasedModels(pullRequests, releasedNames).length === 0) {
    return [];
  }

  // 毎分呼ばれるため、間隔を長くするグループの組織は調べない
  const repositorySources = createHuggingFaceSources().filter((source) => !source.isInfrequent);
  releasedNames.push(
    ...(await fetchOfficialReleasedNames(repositorySources, signal, docsTimeoutMs)),
  );
  return findUnreleasedModels(pullRequests, releasedNames);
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
    label: "開発ソフトの対応コード（GitHub）",
    badge: "LEAK候補",
    stage: "leak",
    async fetchModels(signal) {
      const options = { maxResponseBytes: MAX_RESPONSE_BYTES, headers };
      const body = (await fetchSourceJson(url.href, options, signal)) as { items?: PullRequest[] };
      if (!body.items?.length) {
        throw new Error("GitHub pull request search returned no items");
      }
      return fetchUnreleasedModels(body.items, signal);
    },
  };
}
