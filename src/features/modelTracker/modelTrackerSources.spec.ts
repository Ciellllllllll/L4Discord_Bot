import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { extractTypeUnionLiterals } from "./githubSdkSource.js";
import {
  createSignedToken,
  decodeServiceAccountKey,
  parseQuotaModels,
} from "./googleQuotaSources.js";
import { readRepositories, toHuggingFaceEntries } from "./huggingFaceSource.js";
import { parseLiteLlmModels } from "./liteLlmSource.js";
import {
  createCandidateReleaseMatcher,
  findUnreleasedModels,
  INFERENCE_CODE_SOURCE_ID,
  MODEL_FAMILIES,
} from "./inferenceCodeSource.js";
import { INFERENCE_REPOSITORY_SOURCE_ID } from "./inferenceRepositorySource.js";
import { findLatestLiveBenchRelease, parseLiveBenchTable } from "./liveBenchSource.js";
import { modelGatewaySources, parseGatewayModels } from "./modelGatewaySources.js";
import { parseModelsDevModels } from "./modelsDevSource.js";
import { findReleasedLeaks } from "./modelTrackerReleases.js";
import { createModelTrackerSources } from "./modelTrackerSources.js";
import type { ModelTrackerSource } from "./modelTrackerTypes.js";
import { guessVendorId, modelKey } from "./modelTrackerVendors.js";
import { selectSourcesForScan } from "./modelTrackerWatcher.js";
import { parseOfficialDocsModels } from "./officialDocsSources.js";
import { parseOpenRouterModels } from "./openRouterSource.js";
import {
  createVendorApiSources,
  parseGeminiModels,
  parseOpenAiStyleModels,
} from "./vendorApiSources.js";

test("OpenRouter models drop price variants and aliases, and map vendor spellings", () => {
  const models = parseOpenRouterModels({
    data: [
      { id: "anthropic/claude-opus-5.6", name: "Anthropic: Claude Opus 5.6" },
      { id: "anthropic/claude-opus-5.6:batch", name: "Anthropic: Claude Opus 5.6 (batch)" },
      { id: "~google/gemini-helium-latest", name: "Google: Gemini Helium Latest" },
      { id: "x-ai/grok-5", name: "xAI: Grok 5" },
      { id: "subquadratic/subq-savant-1.5", name: "Subquadratic: SubQ Savant 1.5" },
    ],
  });

  assert.deepEqual(models.map((model) => model.key), [
    "anthropic:claude-opus-5-6",
    "xai:grok-5",
    "subquadratic:subq-savant-1-5",
  ]);
  assert.equal(models[0]!.name, "Claude Opus 5.6");
  assert.equal(models[0]!.url, "https://openrouter.ai/anthropic/claude-opus-5.6");
});

test("unexpected or empty responses are treated as fetch failures", () => {
  assert.throws(() => parseOpenRouterModels({ error: "rate limited" }));
  assert.throws(() => parseOpenRouterModels({ data: [] }));
  assert.throws(() => parseModelsDevModels({ renamedProviders: {} }));
});

test("models.dev reads only first-party providers and skips models hosted for others", () => {
  const models = parseModelsDevModels({
    anthropic: { models: { "claude-opus-5-6": { name: "Claude Opus 5.6" } } },
    moonshotai: { models: { "kimi-k3": { name: "Kimi K3" }, "kimi/kimi-k3": { name: "Kimi K3" } } },
    alibaba: { models: { "glm-5.4": { name: "GLM 5.4" } } },
  });

  assert.deepEqual(models.map((model) => model.key), [
    "anthropic:claude-opus-5-6",
    "moonshotai:kimi-k3",
  ]);
});

test("vendor APIs skip fine-tuned models and strip the Gemini resource prefix", () => {
  const openAi = parseOpenAiStyleModels(
    { data: [{ id: "gpt-6.4" }, { id: "ft:gpt-4.1:my-org::abc123" }] },
    "openai",
    "OpenAI API",
  );
  assert.deepEqual(openAi.map((model) => model.key), ["openai:gpt-6-4"]);

  const gemini = parseGeminiModels({
    models: [{ name: "models/gemini-4-neon", displayName: "Gemini 4 Neon" }],
  });
  assert.deepEqual(
    gemini.map((model) => [model.key, model.name]),
    [["google:gemini-4-neon", "Gemini 4 Neon"]],
  );
});

test("vendor API sources are created only for configured keys", () => {
  const sources = createVendorApiSources({
    OPENAI_API_KEY: "",
    OPENAI_API_BASE: "https://api.openai.com/v1",
    DEEPSEEK_API_KEY: "deepseek-key",
    DEEPSEEK_API_BASE: undefined,
    ANTHROPIC_API_KEY: "",
    GEMINI_API_KEY: "gemini-key",
  });
  assert.deepEqual(sources.map((source) => source.id), ["gemini-api", "deepseek-api"]);
});

test("SDK source reads model IDs from the exported union type only", () => {
  const source = [
    "export type ChatModel =",
    "  | 'gpt-6.4'",
    "  | 'gpt-6.4-mini'",
    "  | (string & {});",
    "export type ImageModel = 'gpt-image-2';",
  ].join("\n");

  assert.deepEqual(extractTypeUnionLiterals(source, "ChatModel"), ["gpt-6.4", "gpt-6.4-mini"]);
  assert.throws(() => extractTypeUnionLiterals(source, "Model"));
});

test("SDK source ignores quoted words in comments inside the union type", () => {
  const source = [
    "export type Model =",
    "  // Don't use 'legacy' names here",
    "  | 'claude-opus-5-6'",
    "  | (string & {});",
  ].join("\n");

  assert.deepEqual(extractTypeUnionLiterals(source, "Model"), ["claude-opus-5-6"]);
});

test("Hugging Face skips quantized variants of the same model", () => {
  const repositories = readRepositories([
    { id: "Qwen/Qwen4-35B-A3B" },
    { id: "Qwen/Qwen4-35B-A3B-FP8" },
    { id: "zai-org/GLM-5.4-BF16" },
  ]);
  const entries = toHuggingFaceEntries(repositories, new Set(), "qwen");
  assert.deepEqual(entries.map((entry) => entry.modelId), ["Qwen4-35B-A3B"]);
  assert.equal(entries[0]!.url, "https://huggingface.co/Qwen/Qwen4-35B-A3B");
});

test("LiteLLM reads only first-party providers and drops key prefixes", () => {
  const models = parseLiteLlmModels({
    sample_spec: { litellm_provider: "openai or cohere" },
    "gemini/gemini-4-neon": { litellm_provider: "gemini" },
    "1024-x-1024/gpt-image-2": { litellm_provider: "openai" },
    "ft:gpt-4.1-2025-04-14": { litellm_provider: "openai" },
    "openai/ft:gpt-4.1-2025-04-14": { litellm_provider: "openai" },
    "bedrock/anthropic.claude-opus-5-6": { litellm_provider: "bedrock" },
  });
  assert.deepEqual(
    models.map((model) => model.key),
    ["google:gemini-4-neon", "openai:gpt-image-2"],
  );
});

test("LiteLLM skips other vendors' models served by a first-party API", () => {
  const models = parseLiteLlmModels({
    "mistral/zai-glm-5-4": { litellm_provider: "mistral" },
    "mistral/deepseek-v4-1-flash-1214": { litellm_provider: "mistral" },
    "openai/qwen3-asr-1-7b": { litellm_provider: "openai" },
    "minimax/deepseek-flash": { litellm_provider: "minimax" },
    // 自社のモデルと、名前から会社を見分けられないモデルは残す
    "mistral/mistral-large-4": { litellm_provider: "mistral" },
    "zai/glm-5.4": { litellm_provider: "zai" },
    "openai/omni-moderation-1": { litellm_provider: "openai" },
  });
  assert.deepEqual(
    models.map((model) => model.key),
    ["mistral:mistral-large-4", "zai:glm-5-4", "openai:omni-moderation-1"],
  );
});

test("LiteLLM skips a -latest alias only when the model itself is listed", () => {
  const models = parseLiteLlmModels({
    "xai/grok-4-7-latest": { litellm_provider: "xai" },
    "xai/grok-4.7": { litellm_provider: "xai" },
    "mistral/mistral-large-latest": { litellm_provider: "mistral" },
  });
  assert.deepEqual(
    models.map((model) => model.key),
    ["xai:grok-4-7", "mistral:mistral-large-latest"],
  );
});

test("models.dev skips other vendors' models served by a first-party API", () => {
  const models = parseModelsDevModels({
    openai: { models: { "gpt-6.4": {}, "qwen3-asr-1-7b": {}, "omni-moderation-1": {} } },
    mistral: {
      models: { "zai-glm-5-4": {}, "deepseek-v4-1-flash-1214": {}, "mistral-large-4": {} },
    },
    zai: { models: { "glm-5.4": {} } },
    minimax: { models: { "deepseek-flash": {}, "MiniMax-M3": {} } },
  });
  assert.deepEqual(models.map((model) => model.key), [
    "openai:gpt-6-4",
    "openai:omni-moderation-1",
    "mistral:mistral-large-4",
    "zai:glm-5-4",
    "minimax:minimax-m3",
  ]);
});

test("the same model gets the same key from OpenRouter and models.dev", () => {
  const [fromOpenRouter] = parseOpenRouterModels({ data: [{ id: "anthropic/claude-opus-5.6" }] });
  const [fromModelsDev] = parseModelsDevModels({
    anthropic: { models: { "claude-opus-5-6": {} } },
  });

  assert.equal(fromOpenRouter!.key, fromModelsDev!.key);
  assert.equal(modelKey("qwen", "qwen3.8-27b"), modelKey("qwen", "qwen-3.8-27b"));
  assert.equal(modelKey("google", "veo3.1"), modelKey("google", "veo-3.1"));
  assert.equal(modelKey("google", "gemma4"), modelKey("google", "gemma-4"));
  assert.equal(modelKey("google", "lyria2"), modelKey("google", "lyria-2"));
  assert.equal(modelKey("meta", "llama3-3-70b-instruct"), modelKey("meta", "llama-3-3-70b-instruct"));
  assert.equal(modelKey("zai", "glm4-32b-0414"), modelKey("zai", "glm-4-32b-0414"));
  assert.equal(modelKey("liquid", "lfm-3.1-7b"), modelKey("liquid", "LFM3.1-7B"));
  assert.equal(modelKey("wan-ai", "wan-2-7-i2v"), modelKey("wan-ai", "wan2-7-i2v"));
  assert.equal(modelKey("minimax", "m5"), modelKey("minimax", "minimax-m5"));
  assert.equal(modelKey("minimax", "h3-max"), modelKey("minimax", "minimax-h3-max"));
  assert.equal(modelKey("minimax", "music-2-6"), modelKey("minimax", "minimax-music-2-6"));
  assert.equal(modelKey("minimax", "music-3"), modelKey("minimax", "minimax-music3"));
  assert.equal(modelKey("upstage", "solar-pro4"), modelKey("upstage", "solar-pro-4"));
  assert.equal(modelKey("google", "nano-banana-4"), modelKey("google", "gemini-nano-banana-4"));
  assert.equal(modelKey("google", "veo-v3.1"), modelKey("google", "veo-3-1"));
  assert.equal(modelKey("qwen", "wan-v2-7-t2v"), modelKey("qwen", "wan-2-7-t2v"));
  assert.equal(modelKey("amazon", "nova-lite-2"), modelKey("amazon", "nova-2-lite"));
  assert.equal(modelKey("openai", "gpt-5.3-chat-latest"), modelKey("openai", "gpt-5.3-chat"));
  assert.notEqual(modelKey("qwen", "Qwen4-0.8B"), modelKey("qwen", "Qwen4-8B"));
  assert.notEqual(modelKey("lgai-exaone", "EXAONE-4.0-1.2B"), modelKey("lgai-exaone", "EXAONE-4.1-2B"));
  assert.equal(modelKey("mistral", "mistral-large-4"), modelKey("mistral", "mistral-large-4-0"));
  assert.equal(modelKey("cohere", "embed-v5-pro"), modelKey("cohere", "embed-v5-0-pro"));
  assert.equal(modelKey("meta", "muse-image-2"), modelKey("meta", "muse-image-2-0"));
  assert.equal(modelKey("xai", "grok-imagine-image-2"), modelKey("xai", "grok-imagine-image-2-0"));
  assert.equal(modelKey("openai", "gpt-4-0613"), "openai:gpt-4-0613");
  assert.equal(modelKey("amazon", "nova-2-lite-v1"), modelKey("amazon", "nova-2-lite"));
  assert.equal(modelKey("anthropic", "claude-sonnet-4-6-v1"), modelKey("anthropic", "claude-sonnet-4-6"));
  assert.equal(modelKey("anthropic", "claude-haiku-6-20270101"), modelKey("anthropic", "claude-haiku-6"));
  assert.notEqual(
    modelKey("anthropic", "claude-3-5-sonnet-v2"),
    modelKey("anthropic", "claude-3-5-sonnet"),
  );
  assert.notEqual(modelKey("cohere", "embed-v4"), modelKey("cohere", "embed"));
});

test("quota models are read from every page, with vendors told apart by name", () => {
  const quota = (dimensions: Record<string, string>) => ({ dimensionsInfos: [{ dimensions }] });
  const quotaService = { label: "Quota", docsUrl: "https://example.com/quotas" };
  const models = parseQuotaModels([
    {
      quotaInfos: [
        quota({ region: "us-central1", base_model: "gemini-4-neon-2-qcd" }),
        quota({ region: "us-east1", base_model: "gemini-4-neon-2-qcd" }),
        quota({ region: "us-east1" }),
      ],
      nextPageToken: "next",
    },
    {
      quotaInfos: [
        quota({ base_model: "anthropic-claude-opus-5-6" }),
        quota({ base_model: "anthropic-anthropic-ge-e2e-test" }),
        quota({ model: "galleon" }),
        quota({ model: "k3p9mfl8q2" }),
      ],
    },
  ], quotaService);
  assert.deepEqual(models.map((model) => model.key), [
    "google:gemini-4-neon-2",
    "anthropic:claude-opus-5-6",
    "other:galleon",
  ]);
});

test("quota token is signed with the service account key", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keyFile = {
    project_id: "my-project",
    client_email: "tracker@my-project.iam.gserviceaccount.com",
    private_key_id: "key-1",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  const key = decodeServiceAccountKey(Buffer.from(JSON.stringify(keyFile)).toString("base64"));
  const token = createSignedToken(key, new Date("2026-12-24T00:00:00Z"));

  const [header, claims, signature] = token.split(".") as [string, string, string];
  const verifier = createVerify("RSA-SHA256").update(`${header}.${claims}`);
  assert.equal(verifier.verify(publicKey, signature, "base64url"), true);
  const decodedClaims = JSON.parse(Buffer.from(claims, "base64url").toString());
  assert.equal(decodedClaims.aud, "https://cloudquotas.googleapis.com/");
  assert.equal(decodedClaims.exp - decodedClaims.iat, 3600);
});

test("a broken service account key fails without leaking its content", () => {
  const encoded = Buffer.from("secret-value").toString("base64");
  assert.throws(
    () => decodeServiceAccountKey(encoded),
    (error: Error) => !error.message.includes("secret"),
  );
});

test("infrequent sources are spread evenly, once each over ten scans", () => {
  const source = (id: string, isInfrequent: boolean): ModelTrackerSource => (
    { id, label: id, badge: "test", isInfrequent, fetchModels: async () => [] }
  );
  // 毎回確認する情報源を間に挟み、並び方によって特定の回へ偏らないことも確かめる
  const infrequentIds = Array.from({ length: 25 }, (_, i) => `infrequent-${i}`);
  const sources = infrequentIds.flatMap((id, i) => (
    [source(`frequent-${i}`, false), source(id, true)]
  ));
  const selectInfrequentIds = (scanIndex: number) => (
    selectSourcesForScan(sources, scanIndex)
      .filter(({ isInfrequent }) => isInfrequent)
      .map(({ id }) => id)
  );

  // どの10回を取っても、それぞれちょうど1回ずつ選ばれる
  for (const firstScan of [0, 7]) {
    const selectedIds = Array.from({ length: 10 }, (_, i) => selectInfrequentIds(firstScan + i));
    assert.deepEqual(selectedIds.flat().sort(), [...infrequentIds].sort());
    assert.ok(selectedIds.every(({ length }) => length === 2 || length === 3));
  }

  // 毎回確認する情報源は常に選ばれ、情報源の並び順（通知の優先順）も保たれる
  for (let scanIndex = 0; scanIndex < 10; scanIndex += 1) {
    const selected = selectSourcesForScan(sources, scanIndex);
    assert.equal(selected.filter(({ isInfrequent }) => !isInfrequent).length, 25);
    assert.deepEqual(selected, sources.filter((item) => selected.includes(item)));
  }
});

test("official docs yield model IDs but not page names or other vendors", () => {
  const page = {
    vendor: "moonshotai",
    label: "Docs",
    url: "https://example.com/llms.txt",
    idPrefix: "kimi-",
  };
  const models = parseOfficialDocsModels([
    "- [Kimi K3.2 Flash](https://example.com/docs/kimi-k3-2-flash-quickstart.md): use",
    "  `kimi-k3.2-flash` or kimi-k3. See kimi-k3-quickstart, kimi-latest and grok-5.",
  ].join("\n"), page);

  assert.deepEqual(models.map((model) => model.modelId), ["kimi-k3.2-flash", "kimi-k3"]);
  assert.throws(() => parseOfficialDocsModels("maintenance", page));
});

test("official docs skip placeholder versions and names of model classes", () => {
  const page = {
    vendor: null,
    label: "Docs",
    url: "https://example.com/models",
    idPrefix: "(?:gpt|gemini|claude)-",
  };
  const text = "gpt-5.x, gemini-2.X, gpt-5-x, gpt-5.4-class, claude-3-family and gpt-5.4-max.";
  assert.deepEqual(
    parseOfficialDocsModels(text, page).map((model) => model.modelId),
    ["gpt-5.4-max"],
  );

  // 文章の中で、モデル名を形容詞のように使った表現
  const prose = "GPT-7-powered apps, GPT-7-level quality, gpt-7-based, the gpt-7-series and gpt-6.";
  assert.deepEqual(
    parseOfficialDocsModels(prose, page).map((model) => model.modelId),
    ["gpt-6"],
  );
});

test("vendors are told apart by the start of the model name", () => {
  for (const family of MODEL_FAMILIES) {
    assert.notEqual(guessVendorId(family), null, family);
  }

  const vendorByModel = {
    "sora-3": "openai",
    "codex-mini": "openai",
    "chatgpt-4o": "openai",
    "o4-mini": "openai",
    o3: "openai",
    "voxtral-mini-3": "mistral",
    ergo: "amazon",
    "nova-2-lite": "amazon",
    "novartis-1": null,
    "omni-1": null,
  };
  for (const [modelId, vendor] of Object.entries(vendorByModel)) {
    assert.equal(guessVendorId(modelId), vendor, modelId);
  }
});

test("LiveBench reads the latest release and skips unknown vendors", () => {
  assert.equal(findLatestLiveBenchRelease('a="20261216",b="20261106"'), "20261216");
  assert.throws(() => findLatestLiveBenchRelease("no releases"));

  const models = parseLiveBenchTable(
    "model,coding\nmistral-5-flash,70\nnemotron-super-vl-3.5-nvfp4,65\ninkling-2-small,60\n",
  );
  assert.deepEqual(models.map((model) => model.key), ["mistral:mistral-5-flash"]);
  assert.throws(() => parseLiveBenchTable("<!doctype html>"));
});

test("support code only yields versions newer than every released model", () => {
  const titles = [
    "Add qwen4 fuse op",
    "[Model] Add Muse Glimmer 1.5 support",
    "Update kimi_k25 launch command",
    "Fix MiniMax FP8 and Qwen TP4 rows",
    "[Docs] Add Mistral-Large-4-1T-A52B recipe",
    "Fix Qwen-7B loading",
  ];
  const released = [
    "qwen3.8-flash",
    "muse-spark-1.3",
    "kimi-k3",
    "minimax-m3",
    "Mistral Large 4",
  ];
  const pullRequests = titles.map((title) => ({ title, html_url: "https://example.com/pull/1" }));

  const models = findUnreleasedModels(pullRequests, released);
  assert.deepEqual(models.map((model) => model.key), ["qwen:qwen-4", "meta:muse-1-5-glimmer"]);
  const nowReleased = [...released, "qwen4-max", "muse-glimmer-1.5"];
  assert.deepEqual(findUnreleasedModels(pullRequests, nowReleased), []);
});

test("quantization bits are not read as a version", () => {
  const titles = [
    "Add gemma-4-8bit support",
    "Fix gemma-4bit loading",
    "Support Gemma 8-bit weights",
    "Load gemma_8bit_quant files",
  ];
  const pullRequests = titles.map((title) => ({ title, html_url: "https://example.com/pull/1" }));
  assert.deepEqual(findUnreleasedModels(pullRequests, ["gemma-4-31b"]), []);

  // 量子化の表記が付いていても、その前の版番号は読む
  const [model] = findUnreleasedModels(pullRequests, ["gemma-3-27b"]);
  assert.equal(model!.modelId, "gemma-4");
});

test("token counts and seconds are not read as a version", () => {
  const titles = [
    "Raise Gemini max output 64k",
    "Gemini 90s timeout",
    "Retry Gemini 9s after a failure",
    "Set gemini-4-8k context",
  ];
  const pullRequests = titles.map((title) => ({ title, html_url: "https://example.com/pull/1" }));
  assert.deepEqual(findUnreleasedModels(pullRequests, ["gemini-4-neon"]), []);

  // 文字量が付いていても、その前の版番号は読む
  const models = findUnreleasedModels(pullRequests, ["gemini-3-pro"]);
  assert.deepEqual(models.map(({ modelId }) => modelId), ["gemini-4"]);
});

test("hours, multipliers and percentages are not read as a version", () => {
  const titles = [
    "Claude 8h cache",
    "Grok 7x faster",
    "deepseek 9% faster",
    "Make Grok 7.5x faster",
    "Set claude-4-8h cache",
  ];
  const pullRequests = titles.map((title) => ({ title, html_url: "https://example.com/pull/1" }));
  const released = ["claude-opus-4", "grok-4", "deepseek-v4"];
  assert.deepEqual(findUnreleasedModels(pullRequests, released), []);

  // 時間が付いていても、その前の版番号は読む
  const models = findUnreleasedModels(pullRequests, ["claude-opus-3", "grok-4", "deepseek-v4"]);
  assert.deepEqual(models.map(({ modelId }) => modelId), ["claude-4"]);
});

test("Claude and GPT products are compared with released versions of the same product", () => {
  const titles = [
    "Add Claude Haiku 5.6 support",
    "Add Claude Fable 5.3",
    "Add gpt-6.3-sol",
    // 公開済みの版、同じ製品の古い版、まだ無い製品の系列の最新版より古い版は、候補にしない
    "Fix Claude Sonnet 5.6 streaming",
    "Fix claude-fable-5-1 pricing",
    "Fix Claude Mythos 5.3 pricing",
    "Fix gpt-6.3-astra pricing",
    "Fix Claude 5.3 pricing",
  ];
  const released = [
    "claude-opus-5.6",
    "claude-sonnet-5.6",
    "claude-haiku-5.5",
    "claude-fable-5.2",
    "gpt-6.3-astra",
  ];
  const pullRequests = titles.map((title) => ({ title, html_url: "https://example.com/pull/1" }));

  const models = findUnreleasedModels(pullRequests, released);
  assert.deepEqual(
    models.map(({ modelId }) => modelId),
    ["claude-5.6-haiku", "claude-5.3-fable", "gpt-6.3-sol"],
  );

  // まだ1つも公開されていない製品でも、系列の最新版と同じ版なら候補にする
  const [haiku] = findUnreleasedModels(pullRequests, ["claude-opus-5.6", "claude-sonnet-5.6"]);
  assert.equal(haiku!.modelId, "claude-5.6-haiku");
});

test("support code yields a new product of an already released version", () => {
  const titles = [
    "Add Nemotron 3.5 Super MTP support",
    "Fix Nemotron 3.5 Lightning layers",
    "Enable Nemotron 3.5 Flash-Attention",
    "Add Nemotron 3 Ultra recipe",
  ];
  const pullRequests = titles.map((title) => ({ title, html_url: "https://example.com/pull/1" }));

  const models = findUnreleasedModels(pullRequests, ["nemotron-3.5-lightning", "nemotron-3-super"]);
  assert.deepEqual(models.map((model) => model.modelId), ["nemotron-3.5-super"]);
});

test("versions of image, audio and other models are not versions of the main model", () => {
  const createPulls = (titles: string[]) => (
    titles.map((title) => ({ title, html_url: "https://example.com/pull/1" }))
  );

  // 公開済みの muse-image-2 があっても、本体の 1.6 は未発表の候補として残る
  const released = ["muse-spark-1.3", "muse-image-2"];
  const [model] = findUnreleasedModels(createPulls(["Add Muse Spark 1.6 support"]), released);
  assert.equal(model!.modelId, "muse-1.6-spark");

  const titles = [
    "Add Muse Image 2.0",
    "Add muse-video-pro-2",
    "Add muse-ocr-2",
    "Add Muse TTS 2",
    "Increase Gemini request timeout 90 seconds",
    "Gemini 90ms latency",
    "Claude 60m cache",
    "Fix Claude error 99",
    "Show Claude 7-day usage limit",
    "Fix Claude 7 day limit reset",
    "Track Claude 7d window",
    "Claude 8-hour cache",
    "Limit Gemini 8 tools",
    "Handle Grok 9 retries",
    "kimi 8 GPUs",
    "Qwen 8 layers",
    "GLM 8 experts",
    "claude 9 files",
    "Add mistral-v7-tekken chat template",
    "Mistral tokenizer v7 support",
    "Bump Claude Code v9",
    "gemini issue 9",
    "Handle Gemini 5xx",
    "Grok 5xx errors",
    "claude 9 issues",
    "Claude 8 agents in parallel",
    "Claude 9 requests",
  ];
  assert.deepEqual(findUnreleasedModels(createPulls(titles), released), []);

  // "Add Qwen4 model" や "Add DeepSeek V5 tool parser" のような正当な追加題名は見落とさない
  const validTitles = [
    "Add Qwen4 model",
    "Add DeepSeek-V5 model",
    "Add DeepSeek V5 tool parser",
    "Support GLM 5.5 model",
    "feat: add claude-opus-6 model",
    "Add GPT-7 model to registry",
  ];
  const validReleased = ["qwen3-max", "deepseek-v4", "glm-5", "claude-opus-5.6", "gpt-6"];
  assert.deepEqual(
    findUnreleasedModels(createPulls(validTitles), validReleased).map((m) => m.modelId),
    ["qwen-4", "deepseek-5", "glm-5.5", "claude-6-opus", "gpt-7"],
  );
  assert.equal(createCandidateReleaseMatcher("muse-2")?.("muse-image-2"), false);
  assert.equal(createCandidateReleaseMatcher("muse-2")?.("muse-spark-2"), true);
});

test("a support code candidate matches its released model by version and product", () => {
  const matchQwen4 = createCandidateReleaseMatcher("qwen-4")!;
  assert.equal(matchQwen4("qwen4-max"), true);
  assert.equal(matchQwen4("qwen3.8-max"), false);
  const matchNemotron = createCandidateReleaseMatcher("nemotron-3.5-super")!;
  assert.equal(matchNemotron("NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-BF16"), true);
  assert.equal(matchNemotron("nemotron-3.5-lightning"), false);
  const matchClaudeOpus = createCandidateReleaseMatcher("claude-5.7-opus")!;
  assert.equal(matchClaudeOpus("claude-opus-5.7"), true);
  assert.equal(matchClaudeOpus("claude-sonnet-5.7"), false);
});

test("leaks match releases by version, and codenames only by the same name", () => {
  const createModel = (vendor: string, modelId: string) => (
    { key: modelKey(vendor, modelId), vendor, modelId, name: null, url: null }
  );
  const createLeak = (vendor: string, modelId: string, sourceId: string) => (
    { key: modelKey(vendor, modelId), vendor, modelId, sourceId }
  );
  const leaks = [
    createLeak("qwen", "qwen-4", INFERENCE_CODE_SOURCE_ID),
    createLeak("other", "flint", INFERENCE_REPOSITORY_SOURCE_ID),
    createLeak("other", "olmo3", INFERENCE_REPOSITORY_SOURCE_ID),
    createLeak("other", "step5", INFERENCE_REPOSITORY_SOURCE_ID),
    createLeak("other", "galleon", "quota"),
    createLeak("other", "galleon-8b", "quota"),
    createLeak("meta", "muse-spark-omni", INFERENCE_REPOSITORY_SOURCE_ID),
    createLeak("google", "gemma-3-1b", "quota"),
  ];
  const models = [
    createModel("qwen", "qwen4-max"),
    createModel("stepfun", "Flint"),
    createModel("stepfun", "Flint-Large"),
    createModel("allenai", "OLMo-32B"),
    createModel("stepfun", "Step-5-Preview"),
    createModel("stepfun", "Step-5.1-Flash"),
    createModel("google", "galleon"),
    createModel("acme", "Galleon-8B"),
    createModel("acme", "Galleon-70B"),
    createModel("meta", "muse-spark-1.3"),
    createModel("google", "gemma-3-4b"),
  ];

  const groups = findReleasedLeaks(leaks, [{ source: { label: "Release" }, models }]);
  assert.deepEqual(
    groups.map((group) => [group.vendor, group.models.map(({ key }) => key), group.leakKeys]),
    [
      ["qwen", ["qwen:qwen-4-max"], ["qwen:qwen-4"]],
      ["stepfun", ["stepfun:flint"], ["other:flint"]],
      ["stepfun", ["stepfun:step-5-preview"], ["other:step5"]],
      ["google", ["google:galleon"], ["other:galleon"]],
      ["acme", ["acme:galleon-8b"], ["other:galleon-8b"]],
    ],
  );
});

test("gateway models are matched to vendors without host, region or price variants", () => {
  const body = {
    data: [
      { id: "bedrock/claude-opus-5-6@us-east-1" },
      { id: "vertex/claude-opus-5-6:flex" },
      { id: "deepinfra/zai-org/GLM-5.4" },
      { id: "Qwen/Qwen4-35B-A3B-TEE" },
      { id: "alibaba/kimi-k3" },
      { id: "nvidia/llama-3.1-nemotron-70b" },
      { id: "dealignai/GLM-5.4-UNCENSORED-TEE" },
      { id: "~google/gemini-helium-latest" },
      { id: "big-pickle" },
    ],
  };
  const known = [
    "anthropic:claude-opus-5-6",
    "zai:glm-5-4",
    "qwen:qwen-4-35b-a3b",
    "moonshotai:kimi-k3",
    "nvidia:llama-3-1-nemotron-70b",
  ];

  const models = parseGatewayModels(body, { label: "Gateway" });
  assert.deepEqual(models.map((model) => model.key), known);
  const all = parseGatewayModels(body, { label: "Gateway", keepsUnknownVendors: true });
  assert.deepEqual(all.map((model) => model.key), [...known, "other:big-pickle"]);
  assert.throws(() => parseGatewayModels({ error: "maintenance" }, { label: "Gateway" }));
});

test("extra vendor aliases match between OpenRouter and gateways", () => {
  const fromOpenRouter = parseOpenRouterModels({
    data: [
      { id: "bytedance-seed/seed-2.1-turbo" },
      { id: "bytedance/ui-tars-1.5-7b" },
      { id: "black-forest-labs/flux-3-image-klein" },
      { id: "particle-ai/particle-1" },
    ],
  });
  const fromGateway = parseGatewayModels(
    [
      { id: "bytedance/seed-2.1-turbo" },
      { id: "bytedance/ui-tars-1.5-7b" },
      { id: "bfl/flux-3-image-klein" },
      { id: "particle/particle-1" },
    ],
    { label: "Gateway", keepsUnknownVendors: true },
  );
  assert.deepEqual(
    fromGateway.map((model) => model.key),
    fromOpenRouter.map((model) => model.key),
  );
});

test("Mistral docs drop anchor date duplicates and redundant -0 versions", () => {
  const page = {
    vendor: "mistral",
    label: "Mistral docs",
    url: "https://docs.mistral.ai/models",
    idPrefix: "(?:mistral|codestral)-",
  };
  const text = [
    "mistral-5-flash",
    "mistral-5-0-flash",
    "mistral-large-5",
    "mistral-large-5-0",
    "mistral-large-5-27-01",
    "codestral-2508",
    "codestral-25-08",
  ].join(" ");
  const models = parseOfficialDocsModels(text, page);
  assert.deepEqual(
    models.map((model) => model.key),
    ["mistral:mistral-5-flash", "mistral:mistral-large-5", "mistral:codestral-2508"],
  );
});

test("Deepgram nova models are not classified as Amazon", () => {
  const body = [{ id: "deepgram/nova-4" }, { id: "amazon/nova-4" }];
  const knownOnly = parseGatewayModels(body, { label: "Gateway" });
  assert.deepEqual(knownOnly.map((model) => model.key), ["amazon:nova-4"]);

  const withUnknown = parseGatewayModels(body, { label: "Gateway", keepsUnknownVendors: true });
  assert.deepEqual(withUnknown.map((model) => model.key), ["deepgram:nova-4", "amazon:nova-4"]);
});

test("gateway aliases get the same key as the model itself", () => {
  const keyByAlias = {
    "poe/gemma-4-31b-vercel": "google:gemma-4-31b",
    "google/gemma-4-31B-turbo-TEE": "google:gemma-4-31b",
    "meta-llama/Llama-3.3-70B-Instruct-Turbo": "meta:llama-3-3-70b-instruct",
    "Qwen/Qwen4-Coder-480B-A35B-Instruct-Turbo": "qwen:qwen-4-coder-480b-a35b-instruct",
    "nvidia/NVIDIA-Nemotron-3.5-Super-VL": "nvidia:nemotron-3-5-super-vl",
    "requesty/nvidia-nemotron-4-nano": "nvidia:nemotron-4-nano",
    // "-turbo" が正式な製品名のモデルは、"-turbo" の無いモデルとは別のもの
    "zai/glm-5-turbo": "zai:glm-5-turbo",
    "openai/gpt-4-turbo": "openai:gpt-4-turbo",
    "alibaba/qwen-turbo": "qwen:qwen-turbo",
  };
  for (const [id, key] of Object.entries(keyByAlias)) {
    const [model] = parseGatewayModels([{ id }], { label: "Gateway" });
    assert.equal(model!.key, key, id);
  }

  // Hugging Face のリポジトリ名にも会社名が付くので、同じキーにそろえる
  const repositories = readRepositories([{ id: "nvidia/NVIDIA-Nemotron-3.5-Super-VL" }]);
  const [entry] = toHuggingFaceEntries(repositories, new Set(), "nvidia");
  assert.equal(modelKey(entry!.vendor, entry!.modelId), "nvidia:nemotron-3-5-super-vl");
  assert.equal(entry!.url, "https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Super-VL");
});

test("host suffixes of Poe are dropped only for Poe", async (t) => {
  const ids = ["minimax-m3.1-flash-e", "deepseek-v4-pro-t", "kimi-k3-di", "glm-5.4-cs"];
  const body = { data: ids.map((id) => ({ id })) };
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const fetchModelIds = async (sourceId: string) => {
    const source = modelGatewaySources.find(({ id }) => id === sourceId)!;
    const models = await source.fetchModels(new AbortController().signal);
    return models.map(({ modelId }) => modelId);
  };

  assert.deepEqual(
    await fetchModelIds("gateway-poe"),
    ["minimax-m3.1-flash", "deepseek-v4-pro", "kimi-k3", "glm-5.4"],
  );
  assert.deepEqual(await fetchModelIds("gateway-novita"), ids);
});

test("gateway IDs that join the vendor with a hyphen are split into vendor and model", () => {
  const expected = {
    "amazon-ergo-1-0": ["amazon", "ergo-1-0"],
    "cohere-embed-v5-pro": ["cohere", "embed-v5-pro"],
    "meta-llama-3.3-70b": ["meta", "llama-3.3-70b"],
    "x-ai-grok-5": ["xai", "grok-5"],
    // 会社名と同じ語で始まるモデル名は、そのまま残す
    "mistral-large-4": ["mistral", "mistral-large-4"],
    "minimax-m3": ["minimax", "minimax-m3"],
    "big-pickle": ["other", "big-pickle"],
  };
  for (const [id, vendorAndModel] of Object.entries(expected)) {
    const [model] = parseGatewayModels([{ id }], { label: "Gateway", keepsUnknownVendors: true });
    assert.deepEqual([model!.vendor, model!.modelId], vendorAndModel, id);
  }
});

test("docs shared by several vendors tell vendors apart and skip anchors", () => {
  const page = {
    vendor: null,
    label: "Cloud docs",
    url: "https://example.com/models",
    idPrefix: "(?:claude|grok)-",
  };
  const text = "[Claude](#claude-5-models) `claude-opus-5-6`, grok-4.7";
  assert.deepEqual(
    parseOfficialDocsModels(text, page).map((model) => model.key),
    ["anthropic:claude-opus-5-6", "xai:grok-4-7"],
  );
});

// 初回の記録は情報源の ID ごとなので、ID が重なると、片方の既存モデルがすべて新着として通知される
test("every source has its own ID", () => {
  const sources = createModelTrackerSources({
    OPENAI_API_KEY: "key",
    OPENAI_API_BASE: "https://api.openai.com/v1",
    DEEPSEEK_API_KEY: "key",
    DEEPSEEK_API_BASE: undefined,
    ANTHROPIC_API_KEY: "key",
    GEMINI_API_KEY: "key",
    GOOGLE_SERVICE_ACCOUNT_KEY_BASE64: "key",
    GITHUB_API_TOKEN: "",
  });
  const ids = sources.map((source) => source.id);
  assert.equal(new Set(ids).size, ids.length);
});
