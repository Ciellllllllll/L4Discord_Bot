import { fetchSourceJson, fetchSourceText } from "./fetchSourceJson.js";
import {
  matchesNormalizedCodename,
  normalizeCodenameTarget,
  normalizePlainModelId,
} from "./modelIdText.js";
import {
  fetchAllReleasedNames,
  findUnreleasedModels,
  MODEL_FAMILIES,
  type InferenceCodeSourceConfig,
  type PullRequest,
} from "./inferenceCodeSource.js";
import type { ModelTrackerSource, SharedSourceModels, TrackedModel } from "./modelTrackerTypes.js";
import { guessVendorId, modelKey, OTHER_VENDOR_ID } from "./modelTrackerVendors.js";
import { mergeDecisionContext } from "./trackedModelList.js";

// モデルを動かす公開ソフトの、モデル別のファイル・開発中のブランチ・対応コードの中身を調べる情報源。
// 対応コードの題名だけを見る inferenceCodeSource では見つからない、題名に出ないモデルを拾う。
type EngineRepository = {
  repository: string;
  branch: string;
  // モデルごとのファイル（またはフォルダ）が並ぶ場所
  modelDirectories: readonly string[];
};

const ENGINE_REPOSITORIES: readonly EngineRepository[] = [
  {
    repository: "huggingface/transformers",
    branch: "main",
    modelDirectories: ["src/transformers/models"],
  },
  {
    repository: "vllm-project/vllm",
    branch: "main",
    // 新しいモデルは vllm/models に、モデルごとのフォルダで追加される。
    // Mistral のモデルだけは、会社名のフォルダの中に並ぶ
    modelDirectories: ["vllm/model_executor/models", "vllm/models", "vllm/models/mistral"],
  },
  {
    repository: "sgl-project/sglang",
    branch: "main",
    modelDirectories: ["python/sglang/srt/models"],
  },
  {
    repository: "ggml-org/llama.cpp",
    branch: "master",
    modelDirectories: ["src/models"],
  },
];

export const INFERENCE_REPOSITORY_SOURCE_ID = "inference-repositories";
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const RECENT_PULL_LIMIT = 30;
// 中身（diff）を調べる対応コードの条件。1回に数件ずつ、作られてから1日以内のものだけを見る。
const PULL_CHECK_LIMIT = 3;
// GitHub の secondary rate limit を避けるため、同時に送るリクエストの数に上限を設ける。
const MAX_CONCURRENT_REQUESTS = 5;
const PULL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MODEL_PULL_PATTERN = /\b(add|adds|support|supports|model|models|new)\b/i;
// 1回の確認で API を10回使う。トークンが無いと1時間に60回までなので、間隔を30分に延ばし、
// リンク展開など、同じ API を使うほかの機能の分を残す。
const ANONYMOUS_INTERVAL_MS = 30 * 60 * 1000;
// モデルではない、共通処理のファイル名。
const SHARED_FILE_PATTERN =
  /^_|(^|[-_])(utils?|common|base|registry|interfaces|config|vision|test)$/;
// 既にあるモデルに、高速化（mtp、dflash など）や別の用途・計算装置への対応を足す派生ファイルの名前。
const VARIANT_FILE_PATTERN =
  /(^|[-_])(mtp|nextn|dspark|dflash\d*|dfly|mla|hip|amd|nvidia|cpu|xpu|reranker)$/;
// モデルではなく会社の名前が付いたフォルダ。中のモデルは modelDirectories に足して読む。
const COMPANY_DIRECTORY_NAMES = ["mistral"];

export type EnginePullRequest = PullRequest & {
  created_at: string;
  head: { ref: string };
};

// 見つけた名前と、その場所。title には、題名と同じ方法で版番号を読む名前を入れる。
type NameMention = PullRequest;

/**
 * ファイル名からモデル名を作る（"qwen4_next.py" → "qwen4-next"）。
 * 共通処理・派生ファイル・会社名のフォルダは null。
 */
export function readModelFileName(fileName: string): string | null {
  const name = fileName.replace(/\.[a-z]+$/, "").toLowerCase();
  // "models.h" のような、ソースではないファイルも除く
  if (
    SHARED_FILE_PATTERN.test(name)
    || VARIANT_FILE_PATTERN.test(name)
    || COMPANY_DIRECTORY_NAMES.includes(name)
    || /\.(h|md|json|txt)$/.test(fileName)
  ) {
    return null;
  }
  return name.replaceAll("_", "-");
}

/** 対応コードの差分から、モデル別の場所に新しく追加されたファイルの、モデル名を取り出す。 */
export function parseAddedModelNames(diff: string, modelDirectory: string): string[] {
  const names = new Set<string>();
  for (const match of diff.matchAll(/^diff --git a\/\S+ b\/(\S+)\r?\nnew file mode/gm)) {
    const path = match[1]!;
    if (!path.startsWith(`${modelDirectory}/`)) {
      continue;
    }
    const name = readModelFileName(path.slice(modelDirectory.length + 1).split("/")[0]!);
    if (name) {
      names.add(name);
    }
  }
  return [...names];
}

/**
 * ブランチ名のうち、系列名のすぐ後ろに版番号が続くもの（"qwen4-moe"、"feat/glm5.4"）だけを残す。
 * "fix/qwen-parser-9" のような、作業の番号を版番号と取り違えないため。
 */
export function hasVersionedModelName(branchName: string): boolean {
  const pattern = new RegExp(`(?<![a-z])(${MODEL_FAMILIES.join("|")})[-_]?[vkm]?\\d`, "i");
  return pattern.test(branchName);
}

/**
 * 版番号を読めない名前（"muse-spark-omni"、"hyenadna"）を、コードネームの候補としてそのまま返す。
 * 版番号を読める名前は、公開済みのモデルと照合してから通知するため、ここでは返さない。
 * 数字を含む名前（"step5"）が公開済みのモデル名（"Step-5-Preview"）の先頭と一致したら、isOldModel を付ける。
 * 一覧から除くと、公開済みの一覧（組織ごとに新しい100件）から後で外れたときに新着として通知されるため、
 * 通知せずに記録だけができるように残す。
 */
export function findCodenames(
  mentions: readonly NameMention[],
  releasedNames: readonly string[],
): TrackedModel[] {
  const normalizedReleasedNames = releasedNames.map((name) => {
    const target = normalizeCodenameTarget(name);
    return { target, plain: target.replace(/[.-]/g, "") };
  });
  const models = new Map<string, TrackedModel>();
  for (const mention of mentions) {
    if (findUnreleasedModels([mention], []).length > 0) {
      continue;
    }
    const modelId = mention.title;
    const vendor = guessVendorId(modelId) ?? OTHER_VENDOR_ID;
    const normalizedName = normalizePlainModelId(modelId);
    // 推論ソフトごとに "modernbert" と "modern-bert" のように区切りが違うため、記号を除いた名前をキーにする
    const key = modelKey(vendor, normalizedName);
    const decisionContext = mention.context ?? mention.title;
    const existing = models.get(key);
    if (existing) {
      const mergedContext = mergeDecisionContext(existing.decisionContext, decisionContext);
      if (mergedContext !== existing.decisionContext) {
        models.set(key, { ...existing, decisionContext: mergedContext });
      }
      continue;
    }
    const isOldModel = normalizedReleasedNames.some(({ target, plain }) => (
      matchesNormalizedCodename(normalizedName, target, plain)
    ));
    models.set(key, {
      key,
      vendor,
      modelId,
      name: null,
      url: mention.html_url,
      isOldModel,
      decisionContext,
    });
  }
  return [...models.values()];
}

/** モデル別のファイルが並ぶ場所の一覧を読む。 */
async function fetchModelFiles(
  { repository, branch }: EngineRepository,
  modelDirectory: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<NameMention[]> {
  const url = `https://api.github.com/repos/${repository}/git/trees/${branch}:${modelDirectory}`;
  const options = { maxResponseBytes: MAX_RESPONSE_BYTES, headers };
  const body = (await fetchSourceJson(url, options, signal)) as { tree?: { path: string }[] };
  if (!body.tree?.length) {
    throw new Error(`${repository} has no model files in ${modelDirectory}`);
  }

  const pageUrl = `https://github.com/${repository}/tree/${branch}/${modelDirectory}`;
  return body.tree.flatMap(({ path }) => {
    const name = readModelFileName(path);
    if (!name) {
      return [];
    }
    return [{
      title: name,
      html_url: `${pageUrl}/${path}`,
      context: `Added model file ${modelDirectory}/${path} in ${repository}`,
    }];
  });
}

/**
 * tasks を先頭から順に、同時に動かす数を limit 以下に抑えて実行し、結果を tasks と同じ順で返す。
 * 1つが失敗したら、新しい処理を始めるのをやめ、最初の失敗を呼び出し元へ伝える。
 */
async function runWithConcurrencyLimit<T>(
  tasks: readonly (() => Promise<T>)[],
  limit: number,
): Promise<T[]> {
  const results: T[] = new Array<T>(tasks.length);
  let nextIndex = 0;
  let isStopped = false;
  let firstError: unknown = null;

  const runWorker = async (): Promise<void> => {
    while (!isStopped) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= tasks.length) {
        return;
      }
      try {
        results[index] = await tasks[index]!();
      } catch (error) {
        if (!isStopped) {
          isStopped = true;
          firstError = error;
        }
        return;
      }
    }
  };

  const workerCount = Math.min(Math.max(limit, 1), tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (isStopped) {
    throw firstError;
  }
  return results;
}

async function fetchRecentPulls(
  engine: EngineRepository,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<EnginePullRequest[]> {
  const url = new URL(`https://api.github.com/repos/${engine.repository}/pulls`);
  url.searchParams.set("state", "open");
  url.searchParams.set("sort", "created");
  url.searchParams.set("direction", "desc");
  url.searchParams.set("per_page", String(RECENT_PULL_LIMIT));
  const options = { maxResponseBytes: MAX_RESPONSE_BYTES, headers };
  return (await fetchSourceJson(url.href, options, signal)) as EnginePullRequest[];
}

/** 中身を調べる対応コードを選ぶ。モデルの追加らしい題名で、まだ調べていない新しいものに限る。 */
export function selectPullsToCheck(
  pulls: readonly EnginePullRequest[],
  checkedUrls: ReadonlySet<string>,
  now: Date,
): EnginePullRequest[] {
  return pulls.filter((pull) => (
    MODEL_PULL_PATTERN.test(pull.title)
    && !checkedUrls.has(pull.html_url)
    && now.getTime() - Date.parse(pull.created_at) < PULL_MAX_AGE_MS
  ));
}

/** 公開ソフトのファイル・ブランチ・対応コードの中身から、未発表のモデルを探す情報源を作る。 */
export function createInferenceRepositorySource(
  config: InferenceCodeSourceConfig,
): ModelTrackerSource {
  const headers: Record<string, string> = { accept: "application/vnd.github+json" };
  if (config.GITHUB_API_TOKEN) {
    headers.authorization = `Bearer ${config.GITHUB_API_TOKEN}`;
  }
  // 中身を調べ終えた対応コードの URL と、そこで追加されていたモデル名
  const checkedPulls = new Map<string, NameMention[]>();
  // 中身の取得に1回失敗した対応コードの URL
  const failedPullUrls = new Set<string>();
  // 最後に確認を始めた時刻（失敗した確認も含む）と、最後に成功した結果
  let lastAttemptedAt: number | null = null;
  let lastModels: TrackedModel[] | null = null;

  return {
    id: INFERENCE_REPOSITORY_SOURCE_ID,
    label: "推論ソフトの新しいモデル（GitHub）",
    badge: "LEAK候補",
    stage: "leak",
    isInfrequent: true,
    async fetchModels(signal, _isBaselineDone, sharedModels?: SharedSourceModels) {
      const now = new Date();
      if (
        !config.GITHUB_API_TOKEN
        && lastAttemptedAt !== null
        && now.getTime() - lastAttemptedAt < ANONYMOUS_INTERVAL_MS
      ) {
        // まだ一度も成功していなければ、空の一覧を正常な結果として記録しないよう、失敗として扱う
        if (!lastModels) {
          throw new Error("GitHub check without a token is waiting after a failure");
        }
        return lastModels;
      }
      lastAttemptedAt = now.getTime();

      // モデル別のファイルと、最近の対応コードの一覧を、同時実行数を抑えて並列に取得する
      const fileMentionsByDirectory = new Map<string, NameMention[]>();
      const pullsByRepository = new Map<string, EnginePullRequest[]>();
      const metadataTasks: (() => Promise<void>)[] = [];
      for (const engine of ENGINE_REPOSITORIES) {
        for (const directory of engine.modelDirectories) {
          metadataTasks.push(async () => {
            const mentions = await fetchModelFiles(engine, directory, headers, signal);
            fileMentionsByDirectory.set(`${engine.repository}:${directory}`, mentions);
          });
        }
        metadataTasks.push(async () => {
          pullsByRepository.set(engine.repository, await fetchRecentPulls(engine, headers, signal));
        });
      }
      await runWithConcurrencyLimit(metadataTasks, MAX_CONCURRENT_REQUESTS);

      // 取得結果を、エンジンとディレクトリの並び順にまとめる
      const fileMentions: NameMention[] = [];
      const branchMentions: NameMention[] = [];
      const pullsToCheck: { pull: EnginePullRequest; engine: EngineRepository }[] = [];
      const openPullUrls = new Set<string>();
      for (const engine of ENGINE_REPOSITORIES) {
        for (const directory of engine.modelDirectories) {
          fileMentions.push(...fileMentionsByDirectory.get(`${engine.repository}:${directory}`)!);
        }
        const pulls = pullsByRepository.get(engine.repository)!;
        pulls.forEach((pull) => openPullUrls.add(pull.html_url));
        branchMentions.push(...pulls
          .filter(({ head }) => hasVersionedModelName(head.ref))
          .map(({ title, head, html_url }) => ({
            title: head.ref,
            html_url,
            context: `PR: ${title} (branch: ${head.ref}) in ${engine.repository}`,
          })));
        const checkedUrls = new Set(checkedPulls.keys());
        pullsToCheck.push(...selectPullsToCheck(pulls, checkedUrls, now)
          .map((pull) => ({ pull, engine })));
      }

      // 一覧から外れた対応コード（クローズ済みなど）の記録を消し、記録が増え続けないようにする
      for (const url of [...checkedPulls.keys(), ...failedPullUrls]) {
        if (!openPullUrls.has(url)) {
          checkedPulls.delete(url);
          failedPullUrls.delete(url);
        }
      }

      // 対応コードの中身を数件だけ並列に調べる。diff のページは、API の回数制限に数えられない
      const selectedPulls = pullsToCheck.slice(0, PULL_CHECK_LIMIT);
      const diffResults = await runWithConcurrencyLimit(
        selectedPulls.map(({ pull }) => async () => {
          const options = { maxResponseBytes: MAX_RESPONSE_BYTES };
          try {
            const diff = await fetchSourceText(`${pull.html_url}.diff`, options, signal);
            return { pull, diff };
          } catch (error) {
            // 確認全体の中断（時間切れなど）は、対応コード側の失敗として数えない
            if (signal.aborted) {
              throw error;
            }
            return { pull, diff: null };
          }
        }),
        MAX_CONCURRENT_REQUESTS,
      );
      for (let i = 0; i < selectedPulls.length; i += 1) {
        const { pull, engine } = selectedPulls[i]!;
        const { diff } = diffResults[i]!;
        if (diff === null) {
          // 1件の失敗（一時的な 503 や、大きすぎる diff）で、ほかの結果を捨てない。
          // 次の確認で1回だけ取り直し、それでも読めなければあきらめる
          if (failedPullUrls.has(pull.html_url)) {
            checkedPulls.set(pull.html_url, []);
          }
          failedPullUrls.add(pull.html_url);
          continue;
        }
        // 切り出した名前は、元の diff（最大8MB）をメモリに残し続けるため、複製して切り離してから記録する
        const names = structuredClone(engine.modelDirectories.flatMap((directory) => (
          parseAddedModelNames(diff, directory)
        )));
        checkedPulls.set(
          pull.html_url,
          names.map((name) => ({
            title: name,
            html_url: pull.html_url,
            context: `PR: ${pull.title}\nAdded model file in ${engine.repository}: ${name}`,
          })),
        );
      }

      // 版番号を読める名前は公開済みのモデルを除き、読めない名前はコードネームの候補にする
      const releasedNames = await fetchAllReleasedNames(signal, sharedModels);
      const modelMentions = [...fileMentions, ...[...checkedPulls.values()].flat()];
      lastModels = [
        ...findUnreleasedModels([...modelMentions, ...branchMentions], releasedNames),
        ...findCodenames(modelMentions, releasedNames),
      ];
      return lastModels;
    },
  };
}
