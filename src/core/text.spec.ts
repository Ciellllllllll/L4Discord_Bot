import assert from "node:assert/strict";
import test from "node:test";
import { stripOptionalMarkdownFence } from "./text.js";

const FENCE = "```";
const MANY_SPACES_LENGTH = 3_000;
const MAX_ELAPSED_MS = 500;

test("stripOptionalMarkdownFence removes a closed fence", () => {
  assert.equal(stripOptionalMarkdownFence(`${FENCE}\n{"ok":true}\n${FENCE}`), "{\"ok\":true}");
});

test("stripOptionalMarkdownFence removes a closed fence with a json label", () => {
  assert.equal(stripOptionalMarkdownFence(`${FENCE}json\n{"ok":true}\n${FENCE}`), "{\"ok\":true}");
  assert.equal(stripOptionalMarkdownFence(`${FENCE}JSON\n{"ok":true}\n${FENCE}`), "{\"ok\":true}");
});

test("stripOptionalMarkdownFence trims text without a fence", () => {
  assert.equal(stripOptionalMarkdownFence("  plain text  "), "plain text");
});

test("stripOptionalMarkdownFence keeps an unclosed fence", () => {
  assert.equal(stripOptionalMarkdownFence(`${FENCE}\n{"ok":true}`), `${FENCE}\n{"ok":true}`);
});

test("stripOptionalMarkdownFence keeps a fence-only string", () => {
  assert.equal(stripOptionalMarkdownFence(FENCE), FENCE);
});

test("stripOptionalMarkdownFence returns empty for an empty string", () => {
  assert.equal(stripOptionalMarkdownFence(""), "");
});

test("stripOptionalMarkdownFence finishes quickly for an unclosed fence with many spaces", () => {
  const input = `${FENCE}${" ".repeat(MANY_SPACES_LENGTH)}x`;
  const startedAt = performance.now();
  const result = stripOptionalMarkdownFence(input);

  assert.equal(result, input);
  assert.ok(performance.now() - startedAt < MAX_ELAPSED_MS);
});
