import assert from "node:assert/strict";
import test from "node:test";
import { parseArxivModels } from "./arxivSource.js";
import {
  benchmarkSources,
  parseAiderModelIds,
  parseMarkdownTableModelIds,
} from "./benchmarkSources.js";
import { parseFalModels } from "./falSource.js";
import { extractBotocoreModelIds, extractZedModelIds } from "./modelDefinitionSources.js";
import { parseSitemapModels, readSitemapUrls, sitemapSources } from "./sitemapSources.js";
import { parseStatusComponents } from "./statusPageSources.js";

test("sitemap pages named after a model are read, and article titles are skipped", () => {
  const site = { vendor: "anthropic", label: "Claude", idPrefix: "claude" };
  const urls = [
    "https://example.com/docs/en/claude-opus-5-6",
    "https://example.com/docs/ja/claude-opus-5-6",
    "https://example.com/docs/en/prompting-claude-sonnet-6",
    "https://example.com/news/claude-opus-5-6-and-sonnet-5-6",
    "https://example.com/news/claude-fable-5-mythos-5",
    "https://example.com/news/claude-3-7-sonnet-is-now-available-in-more-places",
    "https://example.com/docs/en/claude-code",
    "https://example.com/docs/en/claude-5.x",
    "https://example.com/docs/en/claude-3-family",
    "https://example.com/docs/en/claude-opus-5-class",
  ];
  assert.deepEqual(
    parseSitemapModels(urls, site).map(({ key }) => key),
    ["anthropic:claude-opus-5-6", "anthropic:claude-sonnet-6"],
  );
  assert.throws(() => readSitemapUrls("<html>not found</html>"));
});

test("a sitemap index is followed to its child sitemaps", async (t) => {
  const child = "https://ai.google.dev/sitemap_0_of_1.xml";
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => (
    new Response(String(input) === child
      ? "<urlset><url><loc>https://ai.google.dev/models/gemini-4-neon</loc></url></urlset>"
      : `<sitemapindex><sitemap><loc>${child}</loc></sitemap></sitemapindex>`)
  ));

  const source = sitemapSources.find(({ id }) => id === "sitemap-google-ai")!;
  const models = await source.fetchModels(new AbortController().signal);
  assert.deepEqual(models.map(({ key }) => key), ["google:gemini-4-neon"]);
});

test("the AWS SDK gives model names written in its descriptions", () => {
  const text = "<p>Claude Opus 4.1 and Nova 2 are supported. Claude models. Claude Opus 4.1.</p>";
  assert.deepEqual(extractBotocoreModelIds(text), ["claude-opus-4.1", "nova-2"]);
});

test("Zed definitions are read without the fictional models in its tests", () => {
  const text = `"claude-opus-5-6"\n#[cfg(test)]\nmod tests { "claude-opus-99" }`;
  assert.deepEqual(extractZedModelIds(text), ["claude-opus-5-6"]);
});

test("status page components count only when the name has a number", () => {
  const page = { vendor: "openai", label: "OpenAI", origin: "https://status.openai.com" };
  const others = ["Login", "FedRAMP", "Ads API", "API (v2)", ""].map((name) => ({ name }));
  const body = { components: [{ name: "Sora 3 " }, ...others] };
  assert.deepEqual(parseStatusComponents(body, page).map(({ key }) => key), ["openai:sora-3"]);

  // モデルの名前が無いページは正常。監視対象が1件も無い応答は失敗
  assert.deepEqual(parseStatusComponents({ components: others }, page), []);
  assert.throws(() => parseStatusComponents({ components: [] }, page));
  assert.throws(() => parseStatusComponents({ error: "not found" }, page));
});

test("fal pages for each use are merged into one model per version", () => {
  const models = parseFalModels([
    "https://fal.ai/models/openai/gpt-image-2.6/sunburst/edit",
    "https://fal.ai/models/openai/gpt-image-2.6/sunburst",
    "https://fal.ai/models/fal-ai/minimax/v3/text-to-video",
    "https://fal.ai/models/google/gemini-omni-flash/v1.2/edit",
    "https://fal.ai/models/fal-ai/some-upscaler-2",
    "https://fal.ai/pricing",
  ]);
  assert.deepEqual(
    models.map(({ key }) => key),
    ["openai:gpt-image-2-6", "minimax:minimax-3", "google:gemini-omni-1-2-flash"],
  );
});

test("benchmark results give model IDs from commands and tables", () => {
  const yaml = [
    "- dirname: 2025-01-01",
    "  model: Gemini",
    "  command: aider --model gemini/gemini-2.0-pro-exp-02-05",
    "  command: aider --edit-format diff --model gpt-4o-mini",
  ].join("\n");
  assert.deepEqual(parseAiderModelIds(yaml), ["gemini-2.0-pro-exp-02-05", "gpt-4o-mini"]);

  const markdown = [
    "| Rank | Note |",
    "|---|---|",
    "| 1 | gpt-9 |",
    "",
    "| Model | Score |",
    "|---|---:|",
    "| Claude Opus 5.6 (high reasoning) | 98.24% |",
    "| Claude Opus 4.6 Thinking 16K | 90.00% |",
    "| Amazon Ergo 1.0 | 80.00% |",
    "| Qwen 4 Max | 70.00% |",
  ].join("\n");
  assert.deepEqual(
    parseMarkdownTableModelIds(markdown),
    ["claude-opus-5.6", "claude-opus-4.6", "ergo-1.0", "qwen4-max"],
  );
});

test("benchmark models of unknown vendors are skipped", async (t) => {
  const markdown = "| Model |\n|---|\n| Voxtral 3 |\n| Inkling 2 Small |\n| o3 |";
  t.mock.method(globalThis, "fetch", async () => new Response(markdown));
  const source = benchmarkSources.find(({ id }) => id === "benchmark-nyt-connections")!;
  const models = await source.fetchModels(new AbortController().signal);
  assert.deepEqual(models.map(({ key }) => key), ["mistral:voxtral-3", "openai:o3"]);
});

test("arXiv titles keep product names and sizes, but not other words after a version", () => {
  const titles = [
    "GPT-5 Under Scrutiny: A Study",
    "GPT-5 Agents Technical Report",
    "DeepSeek-R1 Thoughtology: Reasoning",
    "Qwen3 Embedding: Advancing Text Embedding",
    "Nemotron 3.5 Super 120B Technical Report",
    "Claude Opus 6: System Card",
  ];
  const entries = titles.map((title) => `<entry><title>${title}</title></entry>`);
  assert.deepEqual(
    parseArxivModels(`<feed>${entries.join("")}</feed>`).map(({ modelId }) => modelId),
    ["qwen3-embedding", "nemotron-3.5-super-120b", "claude-opus-6"],
  );
});

test("arXiv methods named after a model are not models, wherever the extra word is", () => {
  const titles = [
    "MiniMax Sparse Attention 2",
    "GPT4Point: A Unified Framework",
    "LLaMA2Vec: Unsupervised Adaptation",
    "DeepSeekMath-V2: Self-Verifiable Reasoning",
    "Qwen3Guard Technical Report",
    "DeepSeek-VL2: Mixture-of-Experts",
    "GPT-4o System Card: Notes",
    "GPT-4o: System Card",
    "Gemini Robotics 1.5: Pushing the Frontier",
  ];
  const entries = titles.map((title) => `<entry><title>${title}</title></entry>`);
  assert.deepEqual(
    parseArxivModels(`<feed>${entries.join("")}</feed>`).map(({ modelId }) => modelId),
    ["deepseekmath-v2", "qwen3guard", "deepseek-vl2", "gpt-4o", "gemini-robotics-1.5"],
  );
});

test("arXiv papers count only when the title is about a versioned model", () => {
  const titles = [
    "MiniMax-M4: Scaling Sparse Attention",
    "Qwen-Audio-3.1-Captioner\n  Technical Report",
    "Capabilities of Gemini 4 in Medicine",
    "MiniMax-H3 on Ascend NPUs: A Study",
    "Mistral: An Open Model",
  ];
  const entries = titles.map((title, i) => (
    `<entry><id>http://arxiv.org/abs/2612.0000${i}v1</id><title>${title}</title></entry>`
  ));
  const models = parseArxivModels(`<feed>${entries.join("")}</feed>`);
  assert.deepEqual(
    models.map(({ key }) => key),
    ["minimax:minimax-m4", "qwen:qwen-audio-3-1-captioner"],
  );
  assert.equal(models[0]!.url, "https://arxiv.org/abs/2612.00000v1");

  // 論文はあるが該当する題名が無いのは正常。論文が1件も無い feed と、feed でない応答は失敗
  assert.deepEqual(parseArxivModels(`<feed>${entries[2]}</feed>`), []);
  assert.throws(() => parseArxivModels("<feed></feed>"));
  assert.throws(() => parseArxivModels("Rate exceeded."));
});
