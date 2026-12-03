import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDiscordDescription } from "./deepseekDiscord.mjs";

const label = (severity) => ({ major: "重大", minor: "軽微" })[severity] ?? "軽微";

test("returns only the summary when there are no findings", () => {
  assert.equal(buildDiscordDescription("問題はありません。", [], label), "問題はありません。");
  assert.equal(buildDiscordDescription(undefined, [], label), "総評はありません。");
});

test("lists each finding under the summary", () => {
  const description = buildDiscordDescription("3件採用しました。", [
    { severity: "major", path: "scripts/a.mjs", line: 556, title: "検証が全滅すると破棄される" },
    { severity: "minor", path: "scripts/b.mjs", line: 90, title: "総評と`risk_level`が矛盾" },
  ], label);
  assert.match(description, /^3件採用しました。\n\n\*\*見つかった指摘（2件）\*\*\n/);
  assert.match(description, /- `重大` `scripts\/a\.mjs:556` 検証が全滅すると破棄される/);
  // タイトル内の ` は装飾が崩れないよう取り除く
  assert.match(description, /- `軽微` `scripts\/b\.mjs:90` 総評と risk_level が矛盾$/);
});

test("stays within the Discord limit and reports how many findings were left out", () => {
  const comments = Array.from({ length: 80 }, (_, index) => ({ severity: "minor", path: "src/x.ts", line: index + 1, title: "あ".repeat(120) }));
  const description = buildDiscordDescription("総評".repeat(2000), comments, label);
  assert.ok(description.length <= 4096);
  assert.match(description, /\n- ほか\d+件$/);
});

test("breaks masked links and unclosed code blocks", () => {
  const description = buildDiscordDescription("```[見る](https://x.test)", [{ severity: "minor", path: "a", line: 1, title: "[a](https://x.test)" }], label);
  assert.doesNotMatch(description, /\]\(|```/);
});
