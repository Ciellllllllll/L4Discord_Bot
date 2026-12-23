import assert from "node:assert/strict";
import test from "node:test";
import { extractTypeUnionLiterals } from "./githubSdkSource.js";
import { parseHuggingFaceRepositories } from "./huggingFaceSource.js";
import { parseLiteLlmModels } from "./liteLlmSource.js";
import { parseModelsDevModels } from "./modelsDevSource.js";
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
