import type { CoreDeps } from "../../core/deps.js";
import { fetchSourceParsed } from "./fetchSourceJson.js";
import { removeNemotronVendorPrefix } from "./modelIdText.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

export type HuggingFaceSourceLog = Pick<CoreDeps, "log">["log"];

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
// 組織ごとに、新しく作られた順に取得する件数。
// 制約: 非公開で作られてから、この件数より多くのリポジトリが作られた後に公開されたものは、一覧に出ない。
// 件数を増やすと、新しく見える範囲のうち作成から30日以内のものが、再起動後に新着として通知される。
// 増やす前に、30日以内に作られた数が、どの組織でも今の件数より少ないことを確かめる。
const RECENT_REPOSITORY_LIMIT = 100;
// 前回の一覧が無い起動直後だけ、作られてからこの期間を過ぎたリポジトリを、以前から公開されていたとみなす。
const OLD_REPOSITORY_AGE_MS = 30 * 24 * 60 * 60 * 1000;

type HuggingFaceGroup = {
  id: string;
  organizations: readonly { organization: string; vendor: string }[];
  isInfrequent?: boolean;
};

// 監視する公式アカウント（Hugging Face の組織名 → 会社 ID）。
// 中身が空のリポジトリや、利用申請が必要な（Gated）リポジトリも一覧に出るため、公開前に気付ける場合がある。
// 非公開のリポジトリは一覧に出ない。
// 初回の記録はグループ（id）ごとに行う。既存のグループに組織を足すと、その組織の既存モデルが
// すべて新着として通知されるため、組織を足すときは新しいグループを作る。
// キーなしの回数制限は5分に500回。1分ごとのグループの組織は、合計で50くらいまでにする。
const HUGGING_FACE_GROUPS: readonly HuggingFaceGroup[] = [
  {
    id: "hugging-face",
    organizations: [
      { organization: "openai", vendor: "openai" },
      { organization: "google", vendor: "google" },
      { organization: "meta-llama", vendor: "meta" },
      { organization: "mistralai", vendor: "mistral" },
      { organization: "deepseek-ai", vendor: "deepseek" },
      { organization: "Qwen", vendor: "qwen" },
      { organization: "zai-org", vendor: "zai" },
      { organization: "moonshotai", vendor: "moonshotai" },
      { organization: "MiniMaxAI", vendor: "minimax" },
      { organization: "CohereLabs", vendor: "cohere" },
      { organization: "xai-org", vendor: "xai" },
    ],
  },
  {
    // Muse は meta-models、Ergo は Amazon-FMR から公開されている
    id: "hugging-face-nvidia-amazon-meta",
    organizations: [
      { organization: "nvidia", vendor: "nvidia" },
      { organization: "amazon", vendor: "amazon" },
      { organization: "Amazon-FMR", vendor: "amazon" },
      { organization: "meta-models", vendor: "meta" },
      { organization: "facebook", vendor: "meta" },
    ],
  },
  {
    id: "hugging-face-us-labs",
    isInfrequent: true,
    organizations: [
      { organization: "microsoft", vendor: "microsoft" },
      { organization: "apple", vendor: "apple" },
      { organization: "ibm-granite", vendor: "ibm-granite" },
      { organization: "thinkingmachines", vendor: "thinkingmachines" },
      { organization: "PrimeIntellect", vendor: "prime-intellect" },
      { organization: "LiquidAI", vendor: "liquid" },
      { organization: "allenai", vendor: "allenai" },
      { organization: "arcee-ai", vendor: "arcee-ai" },
      { organization: "NousResearch", vendor: "nousresearch" },
      { organization: "Salesforce", vendor: "salesforce" },
      { organization: "ServiceNow-AI", vendor: "servicenow-ai" },
      { organization: "perplexity-ai", vendor: "perplexity" },
      { organization: "deepcogito", vendor: "deepcogito" },
    ],
  },
  {
    id: "hugging-face-china-labs",
    isInfrequent: true,
    organizations: [
      { organization: "tencent", vendor: "tencent" },
      { organization: "baidu", vendor: "baidu" },
      { organization: "ByteDance-Seed", vendor: "bytedance-seed" },
      { organization: "stepfun-ai", vendor: "stepfun" },
      { organization: "XiaomiMiMo", vendor: "xiaomi" },
      { organization: "inclusionAI", vendor: "inclusionai" },
      { organization: "meituan-longcat", vendor: "meituan" },
      { organization: "Kwaipilot", vendor: "kwaipilot" },
      { organization: "openbmb", vendor: "openbmb" },
      { organization: "internlm", vendor: "internlm" },
      { organization: "nex-agi", vendor: "nex-agi" },
      { organization: "Tongyi-MAI", vendor: "tongyi-mai" },
      { organization: "Wan-AI", vendor: "wan-ai" },
    ],
  },
  {
    id: "hugging-face-world-labs",
    isInfrequent: true,
    organizations: [
      { organization: "ai21labs", vendor: "ai21" },
      { organization: "upstage", vendor: "upstage" },
      { organization: "LGAI-EXAONE", vendor: "lgai-exaone" },
      { organization: "naver-hyperclovax", vendor: "naver" },
      { organization: "skt", vendor: "skt" },
      { organization: "sarvamai", vendor: "sarvamai" },
      { organization: "black-forest-labs", vendor: "black-forest-labs" },
      { organization: "stabilityai", vendor: "stabilityai" },
    ],
  },
];
// "-FP8" や "-GGUF" のような量子化・形式違いの版。同じモデルの別版なので通知しない。
export const VARIANT_SUFFIX_PATTERN =
  /-(fp8|fp4|nvfp4|mxfp8|bf16|gguf|awq|gptq|int4|int8|mlx|bnb|executorch|dspark)(-|$)/i;

// 一覧から読み取ったリポジトリ1件。createdAtMs は作られた日時（読めなければ NaN で、どの比較も偽になる）。
type Repository = { id: string; createdAtMs: number };

// 組織1つの、前回の一覧。次の一覧に初めて出てきたリポジトリが、今公開されたものかを見分けるために覚える。
type RepositoryListState = {
  ids: ReadonlySet<string>;
  // ids のうち、以前から公開されていたと判断したもの
  oldIds: ReadonlySet<string>;
  // 一覧の中で最も古い作成日時。件数の上限に届かず、全件が見えていたときは null
  oldestCreatedAtMs: number | null;
};

/** Hugging Face の応答（[{ id: "Qwen/Qwen4-35B-A3B", createdAt: "2026-..." }]）を読み取る。 */
export function readRepositories(body: unknown): Repository[] {
  if (!Array.isArray(body)) {
    throw new Error("Hugging Face model list is not an array");
  }
  return (body as { id?: unknown; createdAt?: unknown }[]).flatMap((item) => (
    typeof item?.id === "string"
      ? [{ id: item.id, createdAtMs: Date.parse(String(item.createdAt)) }]
      : []
  ));
}

/**
 * 一覧に初めて出てきたリポジトリが、以前から公開されていたものかを調べる。
 * createdAt は非公開で作られた日時なので、作成から何日もたって公開されるモデルがある。日数では判断せず、
 * 前回の一覧より古い側（件数の上限で見えていなかった範囲）から繰り上がったものだけを、古いとみなす。
 */
function isOldRepository(
  { id, createdAtMs }: Repository,
  previous: RepositoryListState | undefined,
  now: number,
): boolean {
  // 制約: 起動直後は比べる一覧が無いため、日数で判断する。
  // Bot の停止中に公開されたリポジトリは、作成から30日を過ぎていると通知されない
  if (!previous) {
    return now - createdAtMs > OLD_REPOSITORY_AGE_MS;
  }
  if (previous.ids.has(id)) {
    return previous.oldIds.has(id);
  }
  // 最も古いものと同じ日時なら、上限の件数からあふれて見えていなかったもの
  return previous.oldestCreatedAtMs !== null && createdAtMs <= previous.oldestCreatedAtMs;
}

/** 今回の一覧を、前回の一覧と比べて、次の確認のために覚える形にする。 */
function observeRepositories(
  repositories: readonly Repository[],
  previous: RepositoryListState | undefined,
  now: number,
): RepositoryListState {
  const createdTimes = repositories
    .map(({ createdAtMs }) => createdAtMs)
    .filter((createdAtMs) => Number.isFinite(createdAtMs));
  const isListFull = repositories.length >= RECENT_REPOSITORY_LIMIT && createdTimes.length > 0;
  return {
    ids: new Set(repositories.map(({ id }) => id)),
    oldIds: new Set(
      repositories
        .filter((repository) => isOldRepository(repository, previous, now))
        .map(({ id }) => id),
    ),
    oldestCreatedAtMs: isListFull ? Math.min(...createdTimes) : null,
  };
}

/** リポジトリを追跡用の一覧に変換する。古いものも、公開済みかどうかの照合に使うため、印を付けて残す。 */
export function toHuggingFaceEntries(
  repositories: readonly Repository[],
  oldIds: ReadonlySet<string>,
  vendor: string,
): SourceModelEntry[] {
  const entries: SourceModelEntry[] = [];
  for (const { id } of repositories) {
    const modelId = removeNemotronVendorPrefix(id.slice(id.indexOf("/") + 1));
    if (VARIANT_SUFFIX_PATTERN.test(modelId)) {
      continue;
    }
    entries.push({
      vendor,
      modelId,
      name: null,
      url: `https://huggingface.co/${id}`,
      isOldModel: oldIds.has(id),
    });
  }
  return entries;
}

function createHuggingFaceSource(
  group: HuggingFaceGroup,
  log?: HuggingFaceSourceLog,
): ModelTrackerSource {
  // 組織ごとの、前回の一覧
  const listStates = new Map<string, RepositoryListState>();

  return {
    id: group.id,
    label: "Hugging Face",
    badge: "公開リポジトリ",
    stage: "release",
    isInfrequent: group.isInfrequent,
    async fetchModels(signal, isBaselineDone = true): Promise<TrackedModel[]> {
      // 組織ごとに並列で取得する。グループ内の組織は最大13件で、キーなしの回数制限（5分に500回）には収まる
      const results = await Promise.all(
        group.organizations.map(async ({ organization, vendor }) => {
          try {
            const params = new URLSearchParams({
              author: organization,
              sort: "createdAt",
              direction: "-1",
              limit: String(RECENT_REPOSITORY_LIMIT),
            });
            const url = `https://huggingface.co/api/models?${params.toString()}`;
            const options = { maxResponseBytes: MAX_RESPONSE_BYTES };
            const repositories = await fetchSourceParsed(url, options, signal, async (response) => (
              readRepositories(await response.json())
            ));
            const state = observeRepositories(
              repositories,
              listStates.get(organization),
              Date.now(),
            );
            listStates.set(organization, state);
            return {
              entries: toHuggingFaceEntries(repositories, state.oldIds, vendor),
              error: null,
            };
          } catch (error) {
            // 確認全体の中断（停止や時間切れ）は、呼び出し元へ伝える
            if (signal.aborted) {
              throw error;
            }
            // 1組織の失敗で他の組織の結果を失わず、失敗した組織は次の確認で取り直す
            log?.warn(
              { err: error, sourceId: group.id, organization },
              "model tracker Hugging Face organization fetch failed",
            );
            return { entries: [] as SourceModelEntry[], error };
          }
        }),
      );
      // 初回ベースライン中は、失敗した組織を含まないままベースラインを完了させない。
      // 全組織が失敗したときも、順番に取得していたときと同じエラーを呼び出し元へ伝える
      const firstFailure = results.find(({ error }) => error !== null);
      if (firstFailure && (!isBaselineDone || results.every(({ error }) => error !== null))) {
        throw firstFailure.error;
      }
      return toTrackedModels("Hugging Face", results.flatMap(({ entries }) => entries));
    },
  };
}

/** 前回の一覧を覚える情報源なので、起動ごとに1組作る。 */
export function createHuggingFaceSources(log?: HuggingFaceSourceLog): ModelTrackerSource[] {
  return HUGGING_FACE_GROUPS.map((group) => createHuggingFaceSource(group, log));
}
