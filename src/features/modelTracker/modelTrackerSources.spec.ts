import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { extractTypeUnionLiterals } from "./githubSdkSource.js";
import {
  createSignedToken,
  decodeServiceAccountKey,
  parseQuotaModels,
} from "./googleQuotaSources.js";
import { parseHuggingFaceRepositories } from "./huggingFaceSource.js";
import { parseLiteLlmModels } from "./liteLlmSource.js";
import { findUnreleasedModels, isReleaseOfCandidate } from "./inferenceCodeSource.js";
import { findLatestLiveBenchRelease, parseLiveBenchTable } from "./liveBenchSource.js";
import { parseModelsDevModels } from "./modelsDevSource.js";
import type { ModelTrackerSource } from "./modelTrackerTypes.js";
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
  const entries = parseHuggingFaceRepositories(
    [
      { id: "Qwen/Qwen4-35B-A3B" },
      { id: "Qwen/Qwen4-35B-A3B-FP8" },
      { id: "zai-org/GLM-5.4-BF16" },
    ],
    "qwen",
  );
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

test("the same model gets the same key from OpenRouter and models.dev", () => {
  const [fromOpenRouter] = parseOpenRouterModels({ data: [{ id: "anthropic/claude-opus-5.6" }] });
  const [fromModelsDev] = parseModelsDevModels({
    anthropic: { models: { "claude-opus-5-6": {} } },
  });

  assert.equal(fromOpenRouter!.key, fromModelsDev!.key);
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

test("infrequent sources are checked only once every ten scans", () => {
  const source = (id: string, isInfrequent: boolean): ModelTrackerSource => (
    { id, label: id, badge: "test", isInfrequent, fetchModels: async () => [] }
  );
  const sources = [source("frequent", false), source("infrequent", true)];
  const idsAt = (scanIndex: number) => (
    selectSourcesForScan(sources, scanIndex).map((selected) => selected.id)
  );

  assert.deepEqual(idsAt(0), ["frequent", "infrequent"]);
  assert.deepEqual(idsAt(1), ["frequent"]);
  assert.deepEqual(idsAt(9), ["frequent"]);
  assert.deepEqual(idsAt(10), ["frequent", "infrequent"]);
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

test("LiveBench reads the latest release and tells vendors apart", () => {
  assert.equal(findLatestLiveBenchRelease('a="20261216",b="20261106"'), "20261216");
  assert.throws(() => findLatestLiveBenchRelease("no releases"));

  const models = parseLiveBenchTable("model,coding\nmistral-5-flash,70\ninkling-2-small,60\n");
  assert.deepEqual(
    models.map((model) => model.key),
    ["mistral:mistral-5-flash", "other:inkling-2-small"],
  );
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

test("a support code candidate matches its released model by version and product", () => {
  assert.equal(isReleaseOfCandidate("qwen-4", "qwen4-max"), true);
  assert.equal(isReleaseOfCandidate("qwen-4", "qwen3.8-max"), false);
  const candidate = "nemotron-3.5-super";
  assert.equal(isReleaseOfCandidate(candidate, "NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-BF16"), true);
  assert.equal(isReleaseOfCandidate(candidate, "nemotron-3.5-lightning"), false);
});
