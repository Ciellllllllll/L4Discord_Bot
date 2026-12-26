import assert from "node:assert/strict";
import { test } from "node:test";
import { truncateKeepingSpoiler } from "./spoilerText.js";

for (const [name, text, maxLength, expected] of [
  ["text within the limit", "||abc||", 7, "||abc||"],
  ["plain text", "abcdefghij", 5, "abcd…"],
  ["a cut inside a spoiler", "ab||cdefghij||", 10, "ab||cde…||"],
  ["a cut in the middle of the closing mark", "||abcdef||xyz", 10, "||abcde…||"],
  ["a cut right after a spoiler", "||abc||defghij", 8, "||abc||…"],
  ["a spoiler with no room for its text", "abcd||efghij||", 8, "abcd…"],
  ["a cut in the middle of the opening mark", "abcd||efghij||", 6, "abcd…"],
  ["an unpaired mark", "a || bcdefghij", 8, "a || bc…"],
] as const) {
  void test(`truncates ${name}`, () => {
    assert.equal(truncateKeepingSpoiler(text, maxLength, "…"), expected);
  });
}
