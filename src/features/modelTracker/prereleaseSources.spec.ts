import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test, { type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { azurePriceSource, parseAzurePrices, readAzureModelId } from "./azurePriceSource.js";
import { createBedrockPriceSource, parseBedrockPrices } from "./bedrockPriceSource.js";
import {
  createChatGptWebSource,
  extractOpenAiModelIds,
  findChatGptScriptUrls,
} from "./chatGptWebSource.js";
import { createGoogleQuotaSources } from "./googleQuotaSources.js";
import { fetchUnreleasedModels } from "./inferenceCodeSource.js";
import {
  createInferenceRepositorySource,
  type EnginePullRequest,
  findCodenames,
  hasVersionedModelName,
  parseAddedModelNames,
  readModelFileName,
  selectPullsToCheck,
} from "./inferenceRepositorySource.js";
import { extractQuotedModelIds } from "./modelIdText.js";
import {
  createModelProbeSources,
  guessNextModelIds,
  isExistingModelStatus,
} from "./modelProbeSources.js";
import {
  createPackageSources,
  extractArchiveModelIds,
  parsePackageRelease,
} from "./packageSources.js";

/** fetch を差し替え、URL ごとに決めた応答を返す。問い合わせた URL の一覧を返す。 */
function mockFetch(t: TestContext, respond: (url: string) => Response): string[] {
  const requestedUrls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input);
    requestedUrls.push(url);
    return respond(url);
  });
  return requestedUrls;
}

test("quoted model IDs drop hosts, options and dates, and skip product names", () => {
  const text = [
    `"claude-opus-5-6[1m]"`,
    `"us.anthropic.claude-opus-4-5-20251101-v1:0"`,
    `"amazon.nova-2-lite-v1:0"`,
    `"command-v4"`,
    `'anthropic/claude-sonnet-5.6'`,
    `{\\"slug\\":\\"gpt-5-5-pro\\"}`,
    `"gpt-4o-2024-08-06"`,
    `"claude-code-20250219"`,
    `"claude-desktop"`,
    `"gpt-5.x"`,
    `"claude-3-family"`,
    `"gpt-5.4-class"`,
    `"glm-4.5-x"`,
    `"gemini-3.js"`,
    `claude-opus-9`,
  ].join("\n");
  assert.deepEqual(extractQuotedModelIds(text), [
    "claude-opus-5-6",
    "claude-opus-4-5",
    "nova-2-lite",
    "command-v4",
    "claude-sonnet-5.6",
    "gpt-5-5-pro",
    "gpt-4o",
    "glm-4.5-x",
  ]);
});

test("quoted model IDs merge price variants into the model itself", () => {
  const text = [
    `"claude-opus-6"`,
    `"claude-opus-6-batch"`,
    `"claude-opus-6-free"`,
    `"claude-opus-6-20261224-batch"`,
    `"claude-opus-6-batch-latest"`,
  ].join("\n");
  assert.deepEqual(extractQuotedModelIds(text), ["claude-opus-6"]);
});

test("package metadata gives the version and a tar.gz archive", () => {
  const npm = { version: "2.1.0", dist: { tarball: "https://example.com/a.tgz" } };
  assert.deepEqual(parsePackageRelease(npm, "npm"), {
    version: "2.1.0",
    archiveUrl: "https://example.com/a.tgz",
  });

  // wheel は zip なので選ばない
  const pypi = {
    info: { version: "3.0.0" },
    urls: [
      { packagetype: "bdist_wheel", url: "https://example.com/a.whl" },
      { packagetype: "sdist", url: "https://example.com/a.tar.gz" },
    ],
  };
  assert.equal(parsePackageRelease(pypi, "pypi").archiveUrl, "https://example.com/a.tar.gz");
  assert.throws(() => parsePackageRelease({ error: "not found" }, "npm"));
});

test("package archives keep only the vendor's own models", () => {
  const archive = gzipSync(`a="claude-opus-6";b="gpt-5.5";c="claude-code-1"`);
  assert.deepEqual(extractArchiveModelIds(archive, "anthropic"), ["claude-opus-6"]);
});

test("package archives are downloaded again only when the version changes", async (t) => {
  let version = "1.0.0";
  const requestedUrls = mockFetch(t, (url) => (
    url.endsWith(".tgz")
      ? new Response(new Uint8Array(gzipSync(`"claude-opus-6"`)))
      : Response.json({ version, dist: { tarball: `${url}/${version}.tgz` } })
  ));
  const source = createPackageSources().find(({ id }) => id === "package-claude-code")!;
  const countArchives = () => requestedUrls.filter((url) => url.endsWith(".tgz")).length;
  const signal = new AbortController().signal;

  const firstModels = await source.fetchModels(signal);
  assert.deepEqual(firstModels.map(({ key }) => key), ["anthropic:claude-opus-6"]);
  const archivesPerVersion = countArchives();
  assert.deepEqual(await source.fetchModels(signal), firstModels);
  assert.equal(countArchives(), archivesPerVersion);

  version = "1.0.1";
  await source.fetchModels(signal);
  assert.equal(countArchives(), archivesPerVersion * 2);
});

test("Azure price rows are turned into the model IDs used elsewhere", () => {
  const rows: [string, string, string | null][] = [
    ["Azure OpenAI GPT6", "6.2-astra LoCo Cd Wr Std DZ 1M Tokens", "gpt-6.2-astra"],
    ["Azure OpenAI GPT6 Extn", "63astra ShCo Inp Fl Gl 1M Tokens", "gpt-6.3-astra"],
    ["Azure OpenAI GPT6", "6-astraMI LoCo Cd Wr Flex DZ 1M Tokens", "gpt-6-astra"],
    ["Azure OpenAI GPT5", "gpt-5-codex-ccchd-inp-glbl Tokens", "gpt-5-codex"],
    ["Azure Deepseek Models", "V4 Flash Outp glbl Tokens", "deepseek-v4-flash"],
    ["Azure Grok Models", "4.7 Inp DZ L 1M Tokens", "grok-4.7"],
    ["Azure Baseten Models", "Kimi K3.1 Pro Inp glbl 1M Tokens", "kimi-k3.1-pro"],
    ["MAI Models", "Image 2.7 Flash Image Output DZ 1M Tokens", "mai-image-2.7-flash"],
    ["Azure Mistral Models", "Ministral 3bFTregnl Deployment Hosting Unit", "ministral-3b"],
    ["Azure Mistral Models", "Ministral 3bFTregnl Tokens", "ministral-3b"],
    ["Azure Mistral Models", "Mnstrl 3b Inp FT regnl Tokens", "ministral-3b"],
    ["Azure Fireworks Models", "FW NVIDIA Nemotron 3.5 LN In DZ Tokens", "nemotron-3.5-lightning"],
    ["Azure Fireworks Models", "FW NVIDIA Nemotron 3U Opt DZ Tokens", "nemotron-3-ultra"],
    ["Azure Fireworks Models", "FW MiniMax 3 Inp DZ Tokens", "minimax-m3"],
    ["MAI Models", "Img 2.6 Flash Text In Glbl 1M Tokens", "mai-image-2.6-flash"],
    ["MAI Models", "MAI code flash 11 Inp FT Gl 1M Tokens", "mai-code-1.1-flash"],
    ["Cohere Models", "Embed V5 Pro Txt DZ Tokens", "embed-v5.0-pro"],
    ["Cohere Models", "Embed v4 Img Glbl Tokens", "embed-v4.0"],
    ["Azure Kimi", "Model 7 Inp glbl Tokens", null],
    ["Azure Kimi", "K2.6 Inp glbl Tokens", "kimi-k2.6"],
    ["Cohere Models", "Command A Outp DZ Tokens", null],
    ["Azure OpenAI", "gpt-4o-0806-Inp-glbl Tokens", null],
  ];
  for (const [productName, meterName, expected] of rows) {
    assert.equal(readAzureModelId(productName, meterName), expected, meterName);
  }

  const models = parseAzurePrices([
    { productName: "MAI Models", meterName: "Image 2.5 Image Input DZ Tokens" },
    { productName: "Azure OpenAI GPT6", meterName: "6.1-sol LongCo Opt Flex Gl 1M Tokens" },
    { productName: "Azure OpenAI GPT6", meterName: "6.1-sol LongCo Inp Flex Gl 1M Tokens" },
    { productName: "Azure Baseten Models", meterName: "Inkling 2 Small Inp glbl 1M Tokens" },
  ]);
  assert.deepEqual(models.map(({ key }) => key), ["microsoft:mai-image-2-5", "openai:gpt-6-1-sol"]);
});

test("Azure prices are read from every page", async (t) => {
  // 1ページ目は上限の1000行で埋まり、2ページ目で終わる
  const rows = (meterName: string, count: number) => (
    Array.from({ length: count }, () => ({ productName: "Azure OpenAI GPT6", meterName }))
  );
  const pages: Record<string, unknown[]> = {
    0: rows("6.1-sol Inp Gl 1M Tokens", 1000),
    1000: rows("6.2-astra Inp Gl 1M Tokens", 1),
  };
  const requestedUrls = mockFetch(t, (url) => (
    Response.json({ Items: pages[new URL(url).searchParams.get("$skip")!] })
  ));

  const models = await azurePriceSource.fetchModels(new AbortController().signal);
  assert.deepEqual(models.map(({ key }) => key), ["openai:gpt-6-1-sol", "openai:gpt-6-2-astra"]);
  assert.equal(requestedUrls.length, 2);

  // 行数がちょうど1000件なら、次の空のページで正常に終わる
  pages[1000] = [];
  const firstPageModels = await azurePriceSource.fetchModels(new AbortController().signal);
  assert.deepEqual(firstPageModels.map(({ key }) => key), ["openai:gpt-6-1-sol"]);
});

test("an Azure page without an Items array fails instead of ending the list", async (t) => {
  const row = { productName: "Azure OpenAI GPT6", meterName: "6.1-sol Inp Gl 1M Tokens" };
  const fullPage = { Items: Array.from({ length: 1000 }, () => row) };
  let brokenPage: unknown = {};
  mockFetch(t, (url) => (
    Response.json(new URL(url).searchParams.get("$skip") === "0" ? fullPage : brokenPage)
  ));

  // 1ページ目が読めていても、2ページ目が壊れていれば、欠けた一覧を返さない
  const { signal } = new AbortController();
  await assert.rejects(azurePriceSource.fetchModels(signal), /no Items array/);
  brokenPage = { Items: { error: "unavailable" } };
  await assert.rejects(azurePriceSource.fetchModels(signal), /no Items array/);
});

test("Google quotas are read from every page", async (t) => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keyFile = {
    project_id: "my-project",
    client_email: "tracker@my-project.iam.gserviceaccount.com",
    private_key_id: "key-1",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
  const quotaInfos = (model: string) => [{ dimensionsInfos: [{ dimensions: { model } }] }];
  const requestedUrls = mockFetch(t, (url) => {
    const pageToken = new URL(url).searchParams.get("pageToken");
    return Response.json(pageToken === "page-2"
      ? { quotaInfos: quotaInfos("gemini-4-xenon") }
      : { quotaInfos: quotaInfos("gemini-4-neon"), nextPageToken: "page-2" });
  });

  const [source] = createGoogleQuotaSources({
    GOOGLE_SERVICE_ACCOUNT_KEY_BASE64: Buffer.from(JSON.stringify(keyFile)).toString("base64"),
  });
  const models = await source!.fetchModels(new AbortController().signal);
  assert.deepEqual(models.map(({ key }) => key), ["google:gemini-4-neon", "google:gemini-4-xenon"]);
  assert.equal(requestedUrls.length, 2);
});

const BEDROCK_PRICES =JSON.stringify({
  products: {
    A: {
      attributes: { usagetype: "USE1-openai.gpt-6-luna-mantle-input-tokens-flex", model: "Luna" },
    },
    B: { attributes: { usagetype: "SAE1-zai.glm5-mantle-input-tokens-priority" } },
    C: { attributes: { usagetype: "USE1-xai.grok-4.7-mantle-output-tokens" } },
    D: { attributes: { usagetype: "UGW1-Claude6Opus-output-tokens", model: "Claude Opus 6" } },
    E: { attributes: { usagetype: "USE1-Guardrail" } },
  },
  terms: { OnDemand: { A: { attributes: { model: "Claude Opus 99" } } } },
});

test("Bedrock prices prefer exact IDs, and ignore the terms section", () => {
  assert.deepEqual(parseBedrockPrices(BEDROCK_PRICES).map(({ key }) => key), [
    "openai:gpt-6-luna",
    "xai:grok-4-7",
    "anthropic:claude-opus-6",
  ]);
  assert.throws(() => parseBedrockPrices("{}"));
});

test("Bedrock display names are turned into the model IDs used elsewhere", () => {
  const names = [
    "Nova 2.0 Lite",
    "Nova Sonic 2.0",
    "Nova 2.5 Sonic",
    "Nova Pro Latency Optimized",
    "Ergo 1.0",
    // 重みを公開しているモデルは、料金表での名前が公式の ID とそろわないので読まない
    "Gemma 3 4B",
    "NVIDIA Nemotron Super 3 120B",
    "Mistral Large 3 675B Instruct",
    "Llama 4 Scout 17B",
    "Palmyra Vision 7B",
  ];
  const products = names.map((model) => ({ attributes: { model } }));
  assert.deepEqual(
    parseBedrockPrices(JSON.stringify({ products })).map(({ modelId }) => modelId),
    ["nova-2-lite", "nova-2-sonic", "nova-2.5-sonic", "nova-pro", "ergo-1.0"],
  );
});

test("the Bedrock price list is downloaded again only after a new publication", async (t) => {
  let publicationDate = "2026-12-23T18:29:58Z";
  const requestedUrls = mockFetch(t, (url) => (
    url.endsWith("/region_index.json")
      ? Response.json({ publicationDate })
      : new Response(BEDROCK_PRICES)
  ));
  const source = createBedrockPriceSource();
  const countDownloads = () => requestedUrls.filter((url) => url.endsWith("/index.json")).length;
  const signal = new AbortController().signal;

  const firstModels = await source.fetchModels(signal);
  assert.deepEqual(await source.fetchModels(signal), firstModels);
  assert.equal(countDownloads(), 1);

  publicationDate = "2026-12-24T00:00:00Z";
  await source.fetchModels(signal);
  assert.equal(countDownloads(), 2);
});

test("ChatGPT pages give OpenAI models from embedded JSON and a few scripts", () => {
  const scripts = Array.from({ length: 12 }, (_, i) => (
    `<script src="/cdn/assets/chunk-${i}.js"></script>`
  ));
  const html = [
    `<link href="/cdn/assets/manifest-abc.js">`,
    `<link href="/cdn/assets/chunk-0.js">`,
    ...scripts,
  ].join("");
  const urls = findChatGptScriptUrls(html);
  assert.equal(urls[0], "https://chatgpt.com/cdn/assets/chunk-0.js");
  assert.equal(urls.length, 8);
  assert.equal(new Set(urls).size, 8);

  const text = `[\\"gpt-5-5-pro\\",\\"gpt-7-wm\\",\\"gpt-5-5-instant\\",\\"gpt-5-5-thinking\\"],"sora-3","claude-opus-6"`;
  assert.deepEqual(extractOpenAiModelIds(text), ["gpt-5-5-pro", "gpt-7", "gpt-5-5", "gpt-5-5", "sora-3"]);
});

const CHATGPT_PAGE = [
  `<script src="/cdn/assets/old.js"></script>`,
  `<script src="/cdn/assets/new.js"></script>`,
  `<script>"gpt-7"</script>`,
].join("");

test("a missing ChatGPT script is skipped only after the baseline is recorded", async (t) => {
  let html = CHATGPT_PAGE;
  let isOldScriptMissing = true;
  mockFetch(t, (url) => {
    if (url.endsWith("/old.js")) {
      return isOldScriptMissing
        ? new Response("not found", { status: 404 })
        : new Response(`"gpt-6"`);
    }
    return new Response(url.endsWith("/new.js") ? `"gpt-7-pro"` : html);
  });
  const source = createChatGptWebSource();
  const signal = new AbortController().signal;
  const fetchKeys = async (isBaselineDone: boolean) => (
    (await source.fetchModels(signal, isBaselineDone)).map(({ key }) => key)
  );

  // 初回記録が済むまでは、404 が1つでもあれば欠けた一覧を返さない
  await assert.rejects(fetchKeys(false), /partly missing/);

  isOldScriptMissing = false;
  assert.deepEqual(await fetchKeys(false), ["openai:gpt-7", "openai:gpt-6", "openai:gpt-7-pro"]);

  // 初回記録が済んだ後は、404 のファイルだけを飛ばす
  isOldScriptMissing = true;
  assert.deepEqual(await fetchKeys(true), ["openai:gpt-7", "openai:gpt-7-pro"]);

  // JavaScript が1つも見つからないページは、HTML にモデル ID があっても失敗にする
  html = `<script>"gpt-6"</script>`;
  await assert.rejects(fetchKeys(false), /all missing/);
  await assert.rejects(fetchKeys(true), /all missing/);
});

test("ChatGPT fails when a script is unavailable or every script is missing", async (t) => {
  let respondScript = (_url: string) => new Response("not found", { status: 404 });
  mockFetch(t, (url) => (
    url.endsWith(".js") ? respondScript(url) : new Response(CHATGPT_PAGE)
  ));
  const source = createChatGptWebSource();
  const signal = new AbortController().signal;
  await assert.rejects(source.fetchModels(signal, false), /all missing/);

  // 1つだけの失敗でも、404 でなければ、欠けた一覧を返さない
  respondScript = (url) => (
    url.endsWith("/old.js") ? new Response("", { status: 503 }) : new Response(`"gpt-7-pro"`)
  );
  await assert.rejects(source.fetchModels(signal, true), /HTTP 503/);

  // 初回記録が済んだ後でも、全部のファイルが無ければ失敗にする
  respondScript = () => new Response("not found", { status: 404 });
  await assert.rejects(source.fetchModels(signal, true), /all missing/);
});

test("an aborted ChatGPT scan fails instead of returning a partial list", async (t) => {
  const controller = new AbortController();
  mockFetch(t, (url) => {
    if (url.endsWith(".js")) {
      controller.abort();
      throw controller.signal.reason;
    }
    return new Response(CHATGPT_PAGE);
  });
  const source = createChatGptWebSource();
  await assert.rejects(source.fetchModels(controller.signal), { name: "AbortError" });
});

test("probe candidates are the next versions of the newest generation", () => {
  const published = ["gpt-4.1", "gpt-6.3-astra", "gpt-6.1-sol", "gpt-6-astra", "gpt-image-2", "o3"];
  assert.deepEqual(guessNextModelIds(published, "gpt-"), ["gpt-7", "gpt-6.4-astra", "gpt-6.2-sol"]);
  assert.deepEqual(
    guessNextModelIds(["deepseek-v4-flash", "deepseek-chat"], "deepseek-v"),
    ["deepseek-v5", "deepseek-v4.1-flash"],
  );
  assert.deepEqual(guessNextModelIds(["o3"], "gpt-"), []);
});

test("only 200 and 403 mean that a probed model exists", () => {
  for (const status of [200, 403]) {
    assert.equal(isExistingModelStatus(status), true);
  }
  for (const status of [400, 404]) {
    assert.equal(isExistingModelStatus(status), false);
  }
  // モデルがあるかどうか分からない応答は、「ない」ではなく失敗にする
  for (const status of [401, 429, 500, 503]) {
    assert.throws(() => isExistingModelStatus(status), new RegExp(`HTTP ${status}`));
  }
});

test("probes run only for vendors with a key, and report models that answer", async (t) => {
  const config = {
    OPENAI_API_KEY: "key",
    OPENAI_API_BASE: "https://api.openai.com/v1/",
    DEEPSEEK_API_KEY: "",
    DEEPSEEK_API_BASE: undefined,
  };
  let nextGenerationStatus = 404;
  const requestedUrls = mockFetch(t, (url) => {
    if (url.endsWith("/models")) {
      return Response.json({ data: [{ id: "gpt-6.3-astra" }] });
    }
    const status = url.endsWith("/gpt-6.4-astra") ? 403 : nextGenerationStatus;
    return new Response("{}", { status });
  });

  const sources = createModelProbeSources(config);
  assert.deepEqual(sources.map(({ id }) => id), ["probe-openai"]);
  const models = await sources[0]!.fetchModels(new AbortController().signal);
  assert.deepEqual(models.map(({ key }) => key), ["openai:gpt-6-4-astra"]);
  assert.deepEqual(requestedUrls, [
    "https://api.openai.com/v1/models",
    "https://api.openai.com/v1/models/gpt-7",
    "https://api.openai.com/v1/models/gpt-6.4-astra",
  ]);

  // 1つでも混雑で確かめられなければ、欠けた一覧を返さない
  nextGenerationStatus = 429;
  await assert.rejects(sources[0]!.fetchModels(new AbortController().signal), /HTTP 429/);
});

test("added model files are read from a diff, without shared or edited files", () => {
  const diff = [
    "diff --git a/vllm/models/flint/model.py b/vllm/models/flint/model.py",
    "new file mode 100644",
    "diff --git a/vllm/models/flint/config.py b/vllm/models/flint/config.py",
    "new file mode 100644",
    "diff --git a/vllm/models/qwen4_exp/model.py b/vllm/models/qwen4_exp/model.py",
    "index 111..222 100644",
    "diff --git a/tests/models/test_flint.py b/tests/models/test_flint.py",
    "new file mode 100644",
  ].join("\n");
  assert.deepEqual(parseAddedModelNames(diff, "vllm/models"), ["flint"]);

  assert.equal(readModelFileName("qwen4_next.py"), "qwen4-next");
  assert.equal(readModelFileName("__init__.py"), null);
  assert.equal(readModelFileName("vision_utils.py"), null);
  assert.equal(readModelFileName("models.h"), null);
});

test("files that extend an existing model are not new models", () => {
  const variants = [
    "qwen4_exp_mtp.py",
    "glm5_next_nextn.py",
    "ernie55_dspark.py",
    "gigachat4_dflash2.py",
    "dflash.cpp",
    "hunyuan_v4_dfly.py",
    "inkling2_mtp_hip.py",
    "dspark_mla.py",
    "mistral3_reranker.py",
    "kimi_k3_amd",
  ];
  for (const fileName of variants) {
    assert.equal(readModelFileName(fileName), null, fileName);
  }
  assert.equal(readModelFileName("hyenadna.py"), "hyenadna");
  assert.equal(readModelFileName("mistral_large_4.py"), "mistral-large-4");
});

test("models inside a company directory are read, without the company itself", () => {
  const diff = ["clipstral/model.py", "nvidia/ops/attention.py", "common/layers.py"]
    .map((path) => `vllm/models/mistral/${path}`)
    .map((path) => `diff --git a/${path} b/${path}\nnew file mode 100644`)
    .join("\n");
  assert.deepEqual(parseAddedModelNames(diff, "vllm/models"), []);
  assert.deepEqual(parseAddedModelNames(diff, "vllm/models/mistral"), ["clipstral"]);
});

/**
 * OpenRouter に無い "Qwen 9" の対応コードを、公開済みの一覧と照合する。
 * respondRepositories は Hugging Face、respondDocs は公式資料の応答を返す。
 */
function mockReleasedLists(
  t: TestContext,
  respondRepositories: () => Response,
  respondDocs: () => Response,
) {
  const requestedUrls = mockFetch(t, (url) => {
    if (url.startsWith("https://openrouter.ai/")) {
      return Response.json({ data: [{ id: "openai/gpt-6" }] });
    }
    return url.startsWith("https://huggingface.co/") ? respondRepositories() : respondDocs();
  });
  const pull = { title: "Add Qwen9 support", html_url: "https://github.com/example/pull/1" };
  const fetchKeys = async (signal = new AbortController().signal) => (
    (await fetchUnreleasedModels([pull], signal)).map(({ key }) => key)
  );
  return { requestedUrls, fetchKeys };
}

test("candidates are checked against official repositories and small docs pages", async (t) => {
  let repositoryId = "example/other-model";
  const { requestedUrls, fetchKeys } = mockReleasedLists(
    t,
    () => Response.json([{ id: repositoryId }]),
    () => new Response("", { status: 503 }),
  );

  // 公式資料は補助なので、読めなくても候補を返す。大きい資料（openapi.yaml など）は読まない
  assert.deepEqual(await fetchKeys(), ["qwen:qwen-9"]);
  assert.ok(requestedUrls.some((url) => url.includes("docs.x.ai")));
  assert.ok(!requestedUrls.some((url) => url.endsWith("/openapi.yaml")));

  repositoryId = "Qwen/Qwen9-Max";
  assert.deepEqual(await fetchKeys(), []);
});

test("candidates are not reported while official repositories cannot be read", async (t) => {
  const { fetchKeys } = mockReleasedLists(
    t,
    () => new Response("", { status: 429 }),
    () => new Response("no models"),
  );
  await assert.rejects(fetchKeys(), /HTTP 429/);
});

test("candidates are not reported when the check is cut short", async (t) => {
  // 公式リポジトリは読めたが、公式資料の取得中に時間切れになった
  const controller = new AbortController();
  const { fetchKeys } = mockReleasedLists(
    t,
    () => Response.json([{ id: "example/other-model" }]),
    () => {
      controller.abort();
      throw controller.signal.reason;
    },
  );
  await assert.rejects(fetchKeys(controller.signal), { name: "AbortError" });
});

test("branch names need a version right after the family name", () => {
  assert.equal(hasVersionedModelName("feat/glm5.4-text"), true);
  assert.equal(hasVersionedModelName("add-kimi-k4"), true);
  assert.equal(hasVersionedModelName("fix/qwen-parser-9"), false);
});

test("codenames are names without a readable version", () => {
  const mentions = ["qwen4-next", "muse-spark-omni", "modernbert", "modern-bert", "flint"].map(
    (title) => ({ title, html_url: "https://github.com/example" }),
  );
  const models = findCodenames(mentions, []);
  assert.deepEqual(
    models.map(({ key }) => key),
    ["meta:musesparkomni", "other:modernbert", "other:flint"],
  );
  assert.equal(models[0]!.modelId, "muse-spark-omni");
});

test("codenames with a number are old when a released model starts with the same name", () => {
  const releasedNames = [
    "Step-5-Preview",
    "Step-10-Flash",
    "Molmo3-8B",
    "OLMo-2-1B",
    "MiniCPM 5",
    "DeepSeek-OCR-2",
    "Mistral-Large-4-1T-A52B",
    "EXAONE-4.0-32B",
    "LFM2.5-24B-A2B",
    "sam3.1",
    "diffusiongemma-26B-A4B-it",
    "Unlimited-OCR",
    "Flint-Large",
  ];
  // 数字の無い名前は完全一致（unlimitedocr ↔ Unlimited-OCR）だけ公開済みとみなし、前方一致は使わない。
  // 数字を含む前方一致でも、サイズ表記（-26B）や桁続き（Step-10）、別の小数版（LFM2.5、sam3.1）は一致とみなさない
  const expected: [string, boolean][] = [
    ["step5", true],
    ["step1", false],
    ["molmo3", true],
    ["olmo2", true],
    ["minicpm5", true],
    ["deepseek-ocr2", true],
    ["mistral-large4", true],
    ["exaone4", true],
    ["lfm2", false],
    ["sam3", false],
    ["diffusiongemma2", false],
    ["unlimitedocr", true],
    ["step6", false],
    ["flint", false],
  ];
  const mentions = expected.map(([title]) => ({ title, html_url: "https://github.com/example" }));
  assert.deepEqual(
    findCodenames(mentions, releasedNames).map(({ modelId, isOldModel }) => [modelId, isOldModel]),
    expected,
  );
});

test("only new, unchecked pull requests that add models have their diff read", () => {
  const now = new Date("2026-12-24T00:00:00Z");
  const createPull = (id: number, title: string, createdAt: string): EnginePullRequest => ({
    title,
    html_url: `https://github.com/example/pull/${id}`,
    created_at: createdAt,
    head: { ref: "branch" },
  });
  const pulls = [
    createPull(1, "[Model] Add Flint", "2026-12-23T12:00:00Z"),
    createPull(2, "[Model] Add Flint tests", "2026-12-23T12:00:00Z"),
    createPull(3, "Fix a crash", "2026-12-23T12:00:00Z"),
    createPull(4, "[Model] Add Beam", "2026-12-20T12:00:00Z"),
  ];
  const checkedUrls = new Set(["https://github.com/example/pull/2"]);
  assert.deepEqual(
    selectPullsToCheck(pulls, checkedUrls, now).map(({ html_url }) => html_url),
    ["https://github.com/example/pull/1"],
  );
});

/**
 * 既存のファイル "beam" と、"flint" を追加する対応コード1件がある GitHub を再現する。
 * 返り値の isPullOpen と respondDiff を書き換えると、次の確認での応答が変わる。
 */
function mockInferenceRepositories(t: TestContext, token = "token") {
  const pull: EnginePullRequest = {
    title: "[Model] Add a new model",
    html_url: "https://github.com/vllm-project/vllm/pull/1",
    created_at: new Date().toISOString(),
    head: { ref: "new-model" },
  };
  const diff = [
    "diff --git a/vllm/models/flint/model.py b/vllm/models/flint/model.py",
    "new file mode 100644",
  ].join("\n");
  const github = {
    isDown: false,
    treeRequestCount: 0,
    files: ["beam"],
    isPullOpen: true,
    respondDiff: () => new Response(diff),
  };
  mockFetch(t, (url) => {
    if (url.endsWith(".diff")) {
      return github.respondDiff();
    }
    if (url.includes("/git/trees/")) {
      github.treeRequestCount += 1;
      if (github.isDown) {
        return new Response("", { status: 403 });
      }
      return Response.json({ tree: github.files.map((path) => ({ path })) });
    }
    if (url.includes("/pulls?")) {
      return Response.json(github.isPullOpen && url.includes("vllm-project") ? [pull] : []);
    }
    if (url.startsWith("https://huggingface.co/")) {
      // stepfun-ai は、確認の間隔を長くするグループに入っている組織
      const id = url.includes("author=stepfun-ai&") ? "stepfun-ai/Step-5" : "example/other-model";
      return Response.json([{ id }]);
    }
    return Response.json({ data: [{ id: "openai/gpt-6", name: "GPT-6" }] });
  });

  const source = createInferenceRepositorySource({ GITHUB_API_TOKEN: token });
  const fetchKeys = async (signal = new AbortController().signal) => (
    (await source.fetchModels(signal)).map(({ key }) => key)
  );
  return { github, fetchKeys, source };
}

test("model files are checked against every official repository group", async (t) => {
  const { github, source } = mockInferenceRepositories(t);
  github.isPullOpen = false;
  github.files = ["step5.py", "step6.py"];
  const models = await source.fetchModels(new AbortController().signal);
  assert.deepEqual(
    models.map(({ key, isOldModel }) => [key, isOldModel]),
    [["other:step5", true], ["other:step6", false]],
  );
});

test("a failed diff keeps the other results and is read again next time", async (t) => {
  const { github, fetchKeys } = mockInferenceRepositories(t);
  const respondWithDiff = github.respondDiff;

  github.respondDiff = () => new Response("", { status: 503 });
  assert.deepEqual(await fetchKeys(), ["other:beam"]);

  github.respondDiff = respondWithDiff;
  assert.deepEqual(await fetchKeys(), ["other:beam", "other:flint"]);
});

test("closed pull requests are forgotten, with their models and failures", async (t) => {
  const { github, fetchKeys } = mockInferenceRepositories(t);
  const respondWithDiff = github.respondDiff;

  // 調べ終えた対応コードが閉じられたら、そのモデル名を返さなくなる
  assert.deepEqual(await fetchKeys(), ["other:beam", "other:flint"]);
  github.isPullOpen = false;
  assert.deepEqual(await fetchKeys(), ["other:beam"]);

  // 失敗の記録も消えるので、閉じる前と再開した後に1回ずつ失敗しても、まだ取り直す
  github.respondDiff = () => new Response("", { status: 503 });
  github.isPullOpen = true;
  await fetchKeys();
  github.isPullOpen = false;
  await fetchKeys();
  github.isPullOpen = true;
  await fetchKeys();
  github.respondDiff = respondWithDiff;
  assert.deepEqual(await fetchKeys(), ["other:beam", "other:flint"]);
});

test("aborted scans do not count as failures of the pull request", async (t) => {
  const { github, fetchKeys } = mockInferenceRepositories(t);
  const respondWithDiff = github.respondDiff;

  // diff の取得中に、確認全体の中断が2回続く
  for (let i = 0; i < 2; i += 1) {
    const controller = new AbortController();
    github.respondDiff = () => {
      controller.abort();
      throw controller.signal.reason;
    };
    await assert.rejects(fetchKeys(controller.signal), { name: "AbortError" });
  }

  github.respondDiff = respondWithDiff;
  assert.deepEqual(await fetchKeys(), ["other:beam", "other:flint"]);
});

test("without a token, GitHub is not asked again for 30 minutes even after a failure", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-24T00:00:00Z") });
  const { github, fetchKeys } = mockInferenceRepositories(t, "");
  const minuteMs = 60 * 1000;

  // 一度も成功していない間は、空の一覧ではなく失敗を返す
  github.isDown = true;
  await assert.rejects(fetchKeys(), /HTTP 403/);
  const failedRequestCount = github.treeRequestCount;
  assert.ok(failedRequestCount >= 1);
  github.isDown = false;
  t.mock.timers.tick(29 * minuteMs);
  await assert.rejects(fetchKeys(), /waiting after a failure/);
  assert.equal(github.treeRequestCount, failedRequestCount);

  t.mock.timers.tick(minuteMs);
  const keys = await fetchKeys();
  assert.deepEqual(keys, ["other:beam", "other:flint"]);
  const requestCount = github.treeRequestCount;

  // 成功した後の失敗でも間隔を空け、その間は前回の結果を返す
  github.isDown = true;
  t.mock.timers.tick(30 * minuteMs);
  await assert.rejects(fetchKeys(), /HTTP 403/);
  const countAfterFailure = github.treeRequestCount;
  assert.ok(countAfterFailure > requestCount);
  t.mock.timers.tick(10 * minuteMs);
  assert.deepEqual(await fetchKeys(), keys);
  assert.equal(github.treeRequestCount, countAfterFailure);
});

test("a slow official doc times out on its own without failing leak detection", async (t) => {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("openrouter.ai")) {
      return Response.json({ data: [{ id: "qwen/qwen3-max" }] });
    }
    if (url.includes("huggingface.co")) {
      return Response.json([{ id: "Qwen/Qwen3-Max" }]);
    }
    if (url.includes("api-docs.deepseek.com")) {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      });
    }
    return new Response("docs");
  });

  const pulls = [{ title: "Add Qwen 4 support", html_url: "https://example.com/pull/1" }];
  const models = await fetchUnreleasedModels(pulls, new AbortController().signal, 30);
  assert.deepEqual(models.map(({ modelId }) => modelId), ["qwen-4"]);
});
