import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createHuggingFaceSources } from "./huggingFaceSource.js";
import { fetchAllReleasedNames } from "./inferenceCodeSource.js";
import { createInferenceRepositorySource } from "./inferenceRepositorySource.js";
import { officialDocsSources } from "./officialDocsSources.js";
import { openRouterSource } from "./openRouterSource.js";
import { createSharedSourceModels, shareSourceModels } from "./sharedSourceModels.js";

const MODEL_FILE_BY_DIRECTORY: Record<string, string> = {
  "src/transformers/models": "step5.py",
  "vllm/model_executor/models": "beam.py",
  "vllm/models": "quartz.py",
  "vllm/models/mistral": "clipstral.py",
  "python/sglang/srt/models": "hyenadna.py",
  "src/models": "sparkle.py",
};

// 公式資料のどのページからも、そのページの接頭辞に合うモデル名が1件は読める文章
const DOCS_TEXT = [
  "kimi-k3 deepseek-v4 grok-5 minimax-m3 glm-5 qwen4 command-r7",
  "mistral-large-4 muse-4 gpt-6 claude-5 gemini-4",
].join(" ");

type MockFetchOptions = {
  // 既定の応答より優先して返す。undefined なら既定の応答を使う
  respond?: (url: string) => Response | Promise<Response> | undefined;
  // 1リクエストごとの待ち時間。並列なら完了順が入れ替わる
  delayMs?: (url: string) => number;
};

/**
 * 推論ソフトの確認で使う全 URL に応答する fetch のモックを作る。
 * 返り値の requestedUrls は問い合わせた順の URL、maxActive は同時に実行中だった最大数。
 */
function mockAllFetch(t: TestContext, options: MockFetchOptions = {}) {
  const requestedUrls: string[] = [];
  const active = { api: 0, diff: 0 };
  const maxActive = { api: 0, diff: 0 };
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input);
    requestedUrls.push(url);
    const kind = url.endsWith(".diff")
      ? "diff"
      : url.startsWith("https://api.github.com/")
        ? "api"
        : null;
    if (kind) {
      active[kind] += 1;
      maxActive[kind] = Math.max(maxActive[kind], active[kind]);
    }
    try {
      const delayMs = options.delayMs?.(url) ?? 0;
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      } else {
        await Promise.resolve();
      }
      return (await options.respond?.(url)) ?? defaultResponse(url);
    } finally {
      if (kind) {
        active[kind] -= 1;
      }
    }
  });
  return { requestedUrls, maxActive };
}

function defaultResponse(url: string): Response {
  if (url.endsWith(".diff")) {
    if (url.includes("/vllm-project/vllm/")) {
      return new Response([
        "diff --git a/vllm/models/flint/model.py b/vllm/models/flint/model.py",
        "new file mode 100644",
      ].join("\n"));
    }
    return new Response([
      "diff --git a/python/sglang/srt/models/torch b/python/sglang/srt/models/torch",
      "new file mode 100644",
    ].join("\n"));
  }
  if (url.includes("/git/trees/")) {
    const directory = url.split("/git/trees/")[1]!.split(":")[1]!;
    return Response.json({ tree: [{ path: MODEL_FILE_BY_DIRECTORY[directory] ?? "other.py" }] });
  }
  if (url.includes("/pulls?")) {
    const repository = url.match(/repos\/([^/]+\/[^/]+)\/pulls/)![1]!;
    return Response.json([{
      title: "[Model] Add a new model",
      html_url: `https://github.com/${repository}/pull/1`,
      created_at: new Date().toISOString(),
      head: { ref: "new-model" },
    }]);
  }
  if (url.startsWith("https://huggingface.co/")) {
    const id = url.includes("author=stepfun-ai&") ? "stepfun-ai/Step-5" : "example/other-model";
    return Response.json([{ id }]);
  }
  if (url.startsWith("https://openrouter.ai/")) {
    return Response.json({ data: [{ id: "openai/gpt-6", name: "GPT-6" }] });
  }
  return new Response(DOCS_TEXT);
}

test("parallel GitHub requests keep the concurrency limit and result order", async (t) => {
  // 後ろのエンジンほど先に返るようにして、完了順と結果の順が違っても結果が変わらないことを確かめる
  const repositoryDelay: Record<string, number> = {
    "huggingface/transformers": 12,
    "vllm-project/vllm": 8,
    "sgl-project/sglang": 4,
    "ggml-org/llama.cpp": 0,
  };
  const { requestedUrls, maxActive } = mockAllFetch(t, {
    delayMs: (url) => {
      const repository = url.match(/repos\/([^/]+\/[^/]+)/)?.[1];
      return repository ? repositoryDelay[repository] ?? 0 : 0;
    },
  });
  const source = createInferenceRepositorySource({ GITHUB_API_TOKEN: "token" });

  const models = await source.fetchModels(new AbortController().signal);

  assert.deepEqual(
    models.map(({ key, isOldModel }) => [key, isOldModel]),
    [
      ["other:step5", true],
      ["other:beam", false],
      ["other:quartz", false],
      ["other:clipstral", false],
      ["other:hyenadna", false],
      ["other:sparkle", false],
      ["other:flint", false],
      ["other:torch", false],
    ],
  );
  // 10件の GitHub API と3件の diff を、それぞれ上限以下で並列に取得する
  assert.equal(maxActive.api, 5);
  assert.ok(maxActive.diff <= 5);
  assert.ok(maxActive.diff >= 2);
  assert.ok(requestedUrls.some((url) => url.startsWith("https://api.github.com/")));
});

test("released names fetched in the same scan are not requested again", async (t) => {
  const { requestedUrls } = mockAllFetch(t);
  const sharedModels = createSharedSourceModels();
  const signal = new AbortController().signal;

  // 同じスキャンで、公式資料・Hugging Face・OpenRouter の情報源が先に取得を始める
  const scanSources = [
    ...officialDocsSources.filter((source) => !source.isInfrequent),
    ...createHuggingFaceSources(),
    openRouterSource,
  ].map(shareSourceModels);
  const scanPromises = scanSources.map((source) => source.fetchModels(signal, false, sharedModels));

  const repositorySource = shareSourceModels(
    createInferenceRepositorySource({ GITHUB_API_TOKEN: "token" }),
  );
  const models = await repositorySource.fetchModels(signal, false, sharedModels);
  await Promise.allSettled(scanPromises);

  assert.deepEqual(models.map(({ key }) => key), [
    "other:step5",
    "other:beam",
    "other:quartz",
    "other:clipstral",
    "other:hyenadna",
    "other:sparkle",
    "other:flint",
    "other:torch",
  ]);
  // 公式資料17件、Hugging Face 50件、OpenRouter 1件は1回ずつ。推論ソフト側は GitHub の13件だけ
  assert.equal(requestedUrls.length, 81);
  assert.equal(new Set(requestedUrls).size, 81);
  assert.equal(requestedUrls.filter((url) => url.startsWith("https://openrouter.ai/")).length, 1);
  assert.equal(requestedUrls.filter((url) => url.startsWith("https://huggingface.co/")).length, 50);
});

test("a standalone call still fetches released names as before", async (t) => {
  const { requestedUrls } = mockAllFetch(t);
  const source = createInferenceRepositorySource({ GITHUB_API_TOKEN: "token" });

  const models = await source.fetchModels(new AbortController().signal);

  assert.deepEqual(models.map(({ key }) => key), [
    "other:step5",
    "other:beam",
    "other:quartz",
    "other:clipstral",
    "other:hyenadna",
    "other:sparkle",
    "other:flint",
    "other:torch",
  ]);
  // 共有キャッシュが無いときは、公開済みの一覧も従来どおり自分で取得する
  assert.equal(requestedUrls.length, 81);
  assert.equal(requestedUrls.filter((url) => url.startsWith("https://openrouter.ai/")).length, 1);
  assert.equal(requestedUrls.filter((url) => url.startsWith("https://huggingface.co/")).length, 50);
});

test("a failed diff among parallel diffs keeps other results and is retried", async (t) => {
  let isVllmDiffDown = true;
  mockAllFetch(t, {
    respond: (url) => (
      isVllmDiffDown && url.includes("/vllm-project/vllm/") && url.endsWith(".diff")
        ? new Response("", { status: 503 })
        : undefined
    ),
  });
  const source = createInferenceRepositorySource({ GITHUB_API_TOKEN: "token" });
  const fetchKeys = async () => (
    (await source.fetchModels(new AbortController().signal)).map(({ key }) => key)
  );

  // vllm の diff だけが失敗しても、sglang の diff から見つけた torch は残る
  assert.deepEqual(await fetchKeys(), [
    "other:step5",
    "other:beam",
    "other:quartz",
    "other:clipstral",
    "other:hyenadna",
    "other:sparkle",
    "other:torch",
  ]);

  isVllmDiffDown = false;
  // 前回の確認で記録済みの対応コードは、記録した順（sglang の torch が vllm の flint より先）に並ぶ
  assert.deepEqual(await fetchKeys(), [
    "other:step5",
    "other:beam",
    "other:quartz",
    "other:clipstral",
    "other:hyenadna",
    "other:sparkle",
    "other:torch",
    "other:flint",
  ]);
});

test("an aborted scan rejects with an abort error during parallel requests", async (t) => {
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const controller = new AbortController();
  const source = createInferenceRepositorySource({ GITHUB_API_TOKEN: "token" });

  const fetchPromise = source.fetchModels(controller.signal);
  setTimeout(() => controller.abort(), 0);
  await assert.rejects(fetchPromise, { name: "AbortError" });
});

test("a failed shared fetch is reused as a failure instead of being requested twice", async (t) => {
  mockAllFetch(t);
  const sharedModels = createSharedSourceModels();
  let openRouterCalls = 0;
  const failingOpenRouter = sharedModels.get("openrouter", async () => {
    openRouterCalls += 1;
    throw new Error("OpenRouter is down");
  });
  await assert.rejects(failingOpenRouter, /OpenRouter is down/);

  const source = createInferenceRepositorySource({ GITHUB_API_TOKEN: "token" });
  await assert.rejects(
    source.fetchModels(new AbortController().signal, false, sharedModels),
    /OpenRouter is down/,
  );
  // 並列に始まったほかの取得がテストの後始末と重ならないよう、完了を待つ
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(openRouterCalls, 1);
});

test("shared release names fall back when a source was not fetched in the scan", async (t) => {
  const { requestedUrls } = mockAllFetch(t);
  const sharedModels = createSharedSourceModels();

  const names = await fetchAllReleasedNames(new AbortController().signal, sharedModels);

  assert.ok(names.includes("gpt-6"));
  assert.equal(requestedUrls.filter((url) => url.startsWith("https://openrouter.ai/")).length, 1);
  assert.equal(requestedUrls.filter((url) => url.startsWith("https://huggingface.co/")).length, 50);
});
