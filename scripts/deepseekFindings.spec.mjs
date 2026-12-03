import assert from "node:assert/strict";
import { test } from "node:test";
import { collectDiffLines, filterFindings } from "./deepseekFindings.mjs";

test("tracks new line numbers across hunks and marker-like content", () => {
  const patch = ["@@ -1,3 +1,3 @@", " a", "--- sql comment", "+++x", " b", "@@ -20 +30,2 @@ fn", "-old", "+new", "+more", "\\ No newline at end of file"].join("\n");
  assert.deepEqual([...collectDiffLines(patch)], [1, 2, 3, 30, 31]);
});

test("keeps valid findings and counts the dropped ones", () => {
  const valid = { path: "a.ts", line: "2", severity: "MAJOR", title: "t", body: "b" };
  const result = filterFindings([
    valid,
    { ...valid },
    null,
    { ...valid, line: 999 },
    { ...valid, line: 999 },
    { ...valid, title: "empty", body: "" },
    { ...valid, title: "second", severity: "odd" },
    { ...valid, title: "over the limit" },
  ], (path, line) => path === "a.ts" && line <= 10, 2);
  assert.deepEqual(result.comments.map(({ title, severity }) => [title, severity]), [["t", "major"], ["second", "minor"]]);
  assert.equal(result.dropped, 4);
});
