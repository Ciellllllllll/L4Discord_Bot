import assert from "node:assert/strict";
import test from "node:test";
import { findUnreleasedModels, INFERENCE_CODE_SOURCE_ID } from "./inferenceCodeSource.js";
import { findCodenames, INFERENCE_REPOSITORY_SOURCE_ID } from "./inferenceRepositorySource.js";
import {
  createRejectedCandidateCache,
  filterModelsWithDecisionsApi,
  type DecisionFilterDeps,
} from "./modelTrackerDecisionFilter.js";
import type { TrackedModel } from "./modelTrackerTypes.js";
import { modelKey } from "./modelTrackerVendors.js";
import { parseOfficialDocsModels } from "./officialDocsSources.js";
import { parseSitemapModels } from "./sitemapSources.js";
import { parseStatusComponents } from "./statusPageSources.js";
import { parseArxivModels } from "./arxivSource.js";

function createDeps(apiKey: string | undefined) {
  const warnings: string[] = [];
  const infos: string[] = [];
  const ctx = {
    config: { GEMINI_API_KEY: apiKey },
    log: {
      info: (_: unknown, message: string) => infos.push(message),
      warn: (_: unknown, message: string) => warnings.push(message),
      debug() {},
    },
  } as unknown as DecisionFilterDeps;
  return { ctx, warnings, infos };
}

function createCandidate(
  vendor: string,
  modelId: string,
  decisionContext?: string,
  url = "https://github.com/sgl-project/sglang/pull/61386",
): TrackedModel {
  return {
    key: modelKey(vendor, modelId),
    vendor,
    modelId,
    name: null,
    url,
    decisionContext,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("GEMINI_API_KEY が未設定のときは Decisions API を呼ばず全候補を通過させる", async () => {
  const { ctx } = createDeps(undefined);
  let called = 0;
  const fetchMock = (async () => {
    called += 1;
    return jsonResponse({});
  }) as unknown as typeof fetch;

  const candidate = createCandidate("mistral", "mistral-5-large", "[Perf] mistral_large_5");
  const rejected = await filterModelsWithDecisionsApi(
    ctx,
    new AbortController().signal,
    [{ source: { id: INFERENCE_CODE_SOURCE_ID, label: "GitHub PR" }, models: [candidate] }],
    createRejectedCandidateCache(),
    fetchMock,
  );
  assert.equal(called, 0);
  assert.equal(rejected.size, 0);
});

test("decisionContext の無い構造化ソース候補は Decisions API を呼ばず通過させる", async () => {
  const { ctx } = createDeps("test-key");
  let called = 0;
  const fetchMock = (async () => {
    called += 1;
    return jsonResponse({});
  }) as unknown as typeof fetch;

  const structuredModel = createCandidate("openai", "gpt-6", undefined);
  const rejected = await filterModelsWithDecisionsApi(
    ctx,
    new AbortController().signal,
    [{ source: { id: "vendor-openai", label: "OpenAI API" }, models: [structuredModel] }],
    createRejectedCandidateCache(),
    fetchMock,
  );
  assert.equal(called, 0);
  assert.equal(rejected.size, 0);
});

test("PR 系・リポジトリ系とテキスト系で質問を切り替え、境界値 0.5 で判定し誤検知をキャッシュする", async () => {
  const { ctx, infos } = createDeps("test-key");
  const payloads: { input: string; questions: Record<string, unknown> }[] = [];
  const fetchMock = (async (_url: unknown, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body)) as {
      input: string;
      questions: Record<string, unknown>;
    };
    payloads.push(parsed);
    if (parsed.input.includes("[Perf] mistral_large_5")) {
      return jsonResponse({
        answers: {
          is_new_model_support: { noul: 0.499 },
          is_real_model_mention: { noul: 0.9 },
        },
      });
    }
    if (parsed.input.includes("Added model file vllm/models/flint.py")) {
      return jsonResponse({
        answers: {
          is_new_model_support: { noul: 0.5 },
          is_real_model_mention: { noul: 0.5 },
        },
      });
    }
    return jsonResponse({
      answers: {
        is_real_model_mention: { noul: 0.2 },
        is_model_announcement_or_entry: { noul: 0.1 },
      },
    });
  }) as unknown as typeof fetch;

  const cache = createRejectedCandidateCache();
  const perfFp = createCandidate("mistral", "mistral-5-large", "[Perf] mistral_large_5");
  const repoBoundary = createCandidate(
    "other",
    "flint",
    "Added model file vllm/models/flint.py in vllm-project/vllm",
    "https://github.com/vllm-project/vllm/tree/main/vllm/models/flint.py",
  );
  const paperFp = createCandidate(
    "openai",
    "gpt-5",
    "GPT-5 Under Scrutiny: Evaluation Study",
    "https://arxiv.org/abs/2612.00001",
  );

  const rejected = await filterModelsWithDecisionsApi(
    ctx,
    new AbortController().signal,
    [
      {
        source: { id: INFERENCE_CODE_SOURCE_ID, label: "GitHub PR" },
        models: [perfFp],
      },
      {
        source: { id: INFERENCE_REPOSITORY_SOURCE_ID, label: "推論ソフト" },
        models: [repoBoundary],
      },
      {
        source: { id: "arxiv-model-papers", label: "arXiv" },
        models: [paperFp],
      },
    ],
    cache,
    fetchMock,
  );

  assert.deepEqual([...rejected].sort(), [paperFp.key, perfFp.key].sort());
  assert.equal(payloads.length, 3);
  assert.ok("is_new_model_support" in payloads[0]!.questions);
  assert.ok("is_new_model_support" in payloads[1]!.questions);
  assert.ok("is_model_announcement_or_entry" in payloads[2]!.questions);
  assert.equal(infos.length, 2);
  assert.equal(cache.has(INFERENCE_CODE_SOURCE_ID, perfFp), true);
  assert.equal(cache.has(INFERENCE_REPOSITORY_SOURCE_ID, repoBoundary), false);

  // 同じ誤検知候補はキャッシュから即座に除外され、API は呼ばれない
  const rejectedAgain = await filterModelsWithDecisionsApi(
    ctx,
    new AbortController().signal,
    [{ source: { id: INFERENCE_CODE_SOURCE_ID, label: "GitHub PR" }, models: [perfFp] }],
    cache,
    fetchMock,
  );
  assert.deepEqual([...rejectedAgain], [perfFp.key]);
  assert.equal(payloads.length, 3);
});

test("HTTP 503・不正 JSON・null JSON・answers 欠落・非数値 noul・応答過大時はフェイルオープンする", async () => {
  const badResponses: (() => Response)[] = [
    () => jsonResponse({ error: "unavailable" }, 503),
    () => new Response("{invalid json", { status: 200 }),
    () => jsonResponse(null),
    () => jsonResponse({}),
    () => jsonResponse({
      answers: {
        is_new_model_support: { noul: "0.9" },
        is_real_model_mention: { noul: 0.9 },
      },
    }),
    () => new Response("x".repeat(200 * 1024), { status: 200 }),
  ];

  for (const makeResponse of badResponses) {
    const { ctx, warnings } = createDeps("test-key");
    const fetchMock = (async () => makeResponse()) as unknown as typeof fetch;
    const candidate = createCandidate("mistral", "mistral-5-large", "[Perf] mistral_large_5");
    const rejected = await filterModelsWithDecisionsApi(
      ctx,
      new AbortController().signal,
      [{ source: { id: INFERENCE_CODE_SOURCE_ID, label: "GitHub PR" }, models: [candidate] }],
      createRejectedCandidateCache(),
      fetchMock,
    );
    assert.equal(rejected.size, 0);
    assert.equal(warnings.length, 1);
  }
});

test("HTTP 400・404・429 のサーキットブレーク対象ステータス時は同一スキャン内の残り判定を打ち切る", async () => {
  for (const status of [400, 404, 429]) {
    const { ctx, warnings } = createDeps("test-key");
    let called = 0;
    const fetchMock = (async () => {
      called += 1;
      return jsonResponse({ error: "blocked" }, status);
    }) as unknown as typeof fetch;

    const candidates = Array.from({ length: 12 }, (_, i) => (
      createCandidate("openai", `gpt-${i + 6}`, `PR #${i}`, `https://example.com/${i}`)
    ));
    const rejected = await filterModelsWithDecisionsApi(
      ctx,
      new AbortController().signal,
      [{ source: { id: INFERENCE_CODE_SOURCE_ID, label: "GitHub PR" }, models: candidates }],
      createRejectedCandidateCache(),
      fetchMock,
    );
    assert.equal(rejected.size, 0);
    // 最初の並列バッチ（最大5件）以内でサーキットブレークし、全12件は叩かない
    assert.ok(called <= 5);
    assert.equal(warnings.length, 1);
  }
});

test("親 signal 未中断のまま個別リクエストがタイムアウトしてもフェイルオープンしつつ後続候補を判定する", async () => {
  const { ctx, warnings } = createDeps("test-key");
  const fetchMock = (async (_url: unknown, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body)) as { input: string };
    if (parsed.input.includes("slow-candidate")) {
      throw new DOMException("The operation timed out", "TimeoutError");
    }
    return jsonResponse({
      answers: {
        is_new_model_support: { noul: 0.05 },
        is_real_model_mention: { noul: 0.1 },
      },
    });
  }) as unknown as typeof fetch;

  const slow = createCandidate("openai", "gpt-7", "slow-candidate", "https://example.com/1");
  const fp = createCandidate("mistral", "mistral-5-large", "[Perf] mistral_large_5", "https://example.com/2");
  const rejected = await filterModelsWithDecisionsApi(
    ctx,
    new AbortController().signal,
    [{ source: { id: INFERENCE_CODE_SOURCE_ID, label: "GitHub PR" }, models: [slow, fp] }],
    createRejectedCandidateCache(),
    fetchMock,
  );
  assert.deepEqual([...rejected], [fp.key]);
  assert.equal(warnings.length, 1);
});

test("1スキャンあたりの最大件数制限・並列上限・長文コンテキスト切り詰め・AbortSignal が機能する", async () => {
  const { ctx, warnings } = createDeps("test-key");
  let active = 0;
  let maxActive = 0;
  const sentInputs: string[] = [];
  const fetchMock = (async (_url: unknown, init?: RequestInit) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    const parsed = JSON.parse(String(init?.body)) as { input: string };
    sentInputs.push(parsed.input);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return jsonResponse({
      answers: {
        is_new_model_support: { noul: 0.9 },
        is_real_model_mention: { noul: 0.9 },
      },
    });
  }) as unknown as typeof fetch;

  const longContext = "A".repeat(3_000);
  const candidates = Array.from({ length: 8 }, (_, i) => (
    createCandidate("openai", `gpt-${i + 6}`, longContext, `https://example.com/${i}`)
  ));
  await filterModelsWithDecisionsApi(
    ctx,
    new AbortController().signal,
    [{ source: { id: INFERENCE_CODE_SOURCE_ID, label: "GitHub PR" }, models: candidates }],
    createRejectedCandidateCache(),
    fetchMock,
    6,
  );
  assert.equal(sentInputs.length, 6);
  assert.ok(maxActive <= 5);
  assert.ok(sentInputs[0]!.length < 2_000);
  assert.equal(warnings.length, 1);

  // 開始前に中断済みの signal なら一切呼ばない
  const aborted = new AbortController();
  aborted.abort();
  const beforeCount = sentInputs.length;
  await filterModelsWithDecisionsApi(
    ctx,
    aborted.signal,
    [{ source: { id: INFERENCE_CODE_SOURCE_ID, label: "GitHub PR" }, models: candidates }],
    createRejectedCandidateCache(),
    fetchMock,
  );
  assert.equal(sentInputs.length, beforeCount);
});

test("拒否キャッシュは LRU で動作し、参照された古い候補を追い出さない", () => {
  const cache = createRejectedCandidateCache(2);
  const first = createCandidate("mistral", "mistral-5-large", "ctx-1", "https://example.com/1");
  const second = createCandidate("mistral", "mistral-6-large", "ctx-2", "https://example.com/2");
  const third = createCandidate("mistral", "mistral-7-large", "ctx-3", "https://example.com/3");

  cache.add("src", first);
  cache.add("src", second);
  // first を参照して最近使われた状態にする
  assert.equal(cache.has("src", first), true);
  cache.add("src", third);

  assert.equal(cache.has("src", first), true);
  assert.equal(cache.has("src", second), false);
  assert.equal(cache.has("src", third), true);

  // 1,500文字以降の差分だけが異なる文脈は、API 入力と一致するよう同一キャッシュキーとして扱う
  const longPrefix = "X".repeat(1_500);
  const longA = createCandidate("openai", "gpt-8", `${longPrefix}-tail-a`, "https://example.com/long");
  const longB = createCandidate("openai", "gpt-8", `${longPrefix}-tail-b`, "https://example.com/long");
  cache.add("src", longA);
  assert.equal(cache.has("src", longB), true);
});

test("各テキスト抽出ソースが decisionContext を付与し、同一モデル ID の複数文脈を結合する", () => {
  const prModels = findUnreleasedModels(
    [
      { title: "[Perf] mistral_large_5: speed up", html_url: "https://github.com/org/repo/pull/2" },
      { title: "Add initial support for mistral_large_5", html_url: "https://github.com/org/repo/pull/1" },
    ],
    ["mistral-large-4"],
  );
  assert.equal(prModels.length, 1);
  assert.ok(prModels[0]!.decisionContext?.includes("[Perf] mistral_large_5"));
  assert.ok(prModels[0]!.decisionContext?.includes("Add initial support for mistral_large_5"));

  const codenames = findCodenames(
    [
      {
        title: "flint",
        html_url: "https://github.com/vllm-project/vllm/tree/main/vllm/models/flint.py",
        context: "Added model file vllm/models/flint.py in vllm-project/vllm",
      },
    ],
    [],
  );
  assert.equal(codenames[0]!.decisionContext, "Added model file vllm/models/flint.py in vllm-project/vllm");

  const docsModels = parseOfficialDocsModels(
    "Footnote about gpt-9-alpha. Later in table: gpt-9-alpha is now available.",
    { vendor: "openai", label: "OpenAI", url: "https://example.com/docs", idPrefix: "gpt-" },
  );
  assert.equal(docsModels.length, 1);
  assert.ok(docsModels[0]!.decisionContext?.includes("Footnote about gpt-9-alpha"));
  assert.ok(docsModels[0]!.decisionContext?.includes("Later in table: gpt-9-alpha"));

  const statusModels = parseStatusComponents(
    { components: [{ name: "Sora 3 Video API" }] },
    { vendor: "openai", label: "OpenAI Status", origin: "https://status.openai.com" },
  );
  assert.equal(statusModels[0]!.decisionContext, "Sora 3 Video API");

  const sitemapModels = parseSitemapModels(
    ["https://ai.google.dev/gemini-api/docs/models/gemini-4-neon"],
    { vendor: "google", label: "Gemini Docs", idPrefix: "gemini" },
  );
  assert.equal(sitemapModels[0]!.decisionContext, "/gemini-api/docs/models/gemini-4-neon");

  const arxivModels = parseArxivModels(
    "<feed><entry><title>Qwen-4 Technical Report</title><id>http://arxiv.org/abs/2612.12345</id></entry></feed>",
  );
  assert.equal(arxivModels[0]!.decisionContext, "Qwen-4 Technical Report");
});
