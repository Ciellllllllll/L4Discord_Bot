import assert from "node:assert/strict";
import { test } from "node:test";
import { applyVerdicts, buildVerifiedReview, findLocalImports, formatFiles, packFiles, selectRelatedFiles } from "./deepseekVerify.mjs";

const contents = new Map([
  ["src/a.ts", 'import { b } from "./b.js";\nb();'],
  ["src/b.ts", "export function b() {}"],
  ["src/c.ts", 'const { b } = await import("./b.js");'],
]);

test("resolves .js specifiers to TypeScript sources and ignores packages", () => {
  assert.deepEqual(findLocalImports("src/a.ts", contents.get("src/a.ts"), contents), ["src/b.ts"]);
  assert.deepEqual(findLocalImports("src/x.ts", 'import z from "zod";', contents), []);
});

test("always includes the target, then its imports and importers within the limit", () => {
  assert.deepEqual(selectRelatedFiles("src/b.ts", contents, 10_000), { included: ["src/b.ts", "src/a.ts", "src/c.ts"], omitted: [] });
  assert.deepEqual(selectRelatedFiles("src/a.ts", contents, 1), { included: ["src/a.ts"], omitted: ["src/b.ts"] });
  assert.deepEqual(selectRelatedFiles("src/missing.ts", contents, 10), { included: [], omitted: ["src/missing.ts"] });
  assert.match(formatFiles(["src/a.ts"], contents), /FILE: src\/a\.ts\n1: import .*\n2: b\(\);/);
});

const comments = ["real", "false", "unsure", "invented", "empty", "missing"].map((title) => ({ title, severity: "minor" }));

test("keeps only confirmed findings whose quotes exist in the code", () => {
  const result = applyVerdicts(comments, [
    { index: 0, verdict: "confirmed", evidence: ["export  function b() {}"] },
    { index: 1, verdict: "refuted", reason: "定義済み" },
    { index: 2, verdict: "uncertain" },
    { index: 3, verdict: "confirmed", evidence: ["notInTheCode()"] },
    { index: 4, verdict: "confirmed", evidence: [] },
  ], contents.get("src/b.ts"));
  assert.deepEqual(result.confirmed.map((comment) => comment.title), ["real"]);
  assert.deepEqual(result.rejected.map((comment) => comment.title), ["false", "invented", "empty"]);
  assert.deepEqual(result.unverified.map((comment) => comment.title), ["unsure", "missing"]);
});

test("treats malformed or contradictory answers as unverified", () => {
  const one = [{ title: "x", severity: "major" }];
  for (const verdicts of [undefined, [null], [{ index: 0, verdict: "yes" }], [{ index: 0, verdict: "confirmed" }, { index: 0, verdict: "refuted" }]]) {
    assert.equal(applyVerdicts(one, verdicts, "").unverified.length, 1);
  }
});

test("accepts string indexes and quotes copied with line numbers", () => {
  const result = applyVerdicts([{ title: "x" }], [{ index: "0", verdict: "confirmed", evidence: ["1: export function b() {}"] }], contents.get("src/b.ts"));
  assert.equal(result.confirmed.length, 1);
});

test("drops the original summary and risk when a finding is removed", () => {
  const review = { summary: "重大な問題があります", risk_level: "high" };
  const result = buildVerifiedReview(review, { confirmed: [], rejected: [{}], unverified: [] });
  assert.equal(result.risk_level, "low");
  assert.doesNotMatch(result.summary, /重大/);
  assert.equal(buildVerifiedReview(review, { confirmed: [{ severity: "major" }], rejected: [], unverified: [] }).summary, review.summary);
});

test("accepts a single quote string and quotes copied with diff markers", () => {
  for (const evidence of ["export function b() {}", ["+export function b() {}"]]) {
    const result = applyVerdicts([{ title: "x" }], [{ index: 0, verdict: "confirmed", evidence }], contents.get("src/b.ts"));
    assert.equal(result.confirmed.length, 1);
  }
});

test("marks clean reviews and never shows an unchecked finding as low risk", () => {
  const review = { summary: "SQLインジェクションの脆弱性があります", risk_level: "high" };
  const none = { confirmed: [], rejected: [], unverified: [] };
  assert.deepEqual(buildVerifiedReview(review, none), { summary: `採用した指摘はありません。
変更内容: ${review.summary}`, risk_level: "low" });
  assert.match(buildVerifiedReview(review, none, { remarks: ["補足。"] }).summary, /変更内容: SQL.*\n補足。$/);
  assert.equal(buildVerifiedReview(review, none, { dropped: 1 }).risk_level, "unknown");
  assert.equal(buildVerifiedReview(review, { ...none, unverified: [{}] }).risk_level, "unknown");
  assert.match(buildVerifiedReview(review, none, { notes: ["未確認あり。"] }).summary, /未確認あり。$/);
  assert.equal(buildVerifiedReview(review, { ...none, confirmed: [{ severity: "major" }], unverified: [{}] }).risk_level, "high");
});

test("packs files within the limit and reports the rest", () => {
  const packed = packFiles([...contents.keys(), "src/missing.ts"], contents, 100);
  assert.ok(packed.text.length <= 100);
  assert.deepEqual([...packed.included, ...packed.omitted].sort(), ["src/a.ts", "src/b.ts", "src/c.ts", "src/missing.ts"]);
  assert.ok(packed.included.length > 0 && packed.omitted.includes("src/missing.ts"));
});
