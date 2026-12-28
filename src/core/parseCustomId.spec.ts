import assert from "node:assert/strict";
import { test } from "node:test";
import { getCustomIdSuffix } from "./parseCustomId.js";

test("getCustomIdSuffix returns the text after the prefix when the prefix matches", () => {
  assert.equal(getCustomIdSuffix("rem_manage_edit:row-1", "rem_manage_edit:"), "row-1");
  assert.equal(getCustomIdSuffix("appeal_review:abc|approve", "appeal_review:"), "abc|approve");
});

test("getCustomIdSuffix returns null when the prefix does not match", () => {
  assert.equal(getCustomIdSuffix("rem_manage_delete:row-1", "rem_manage_edit:"), null);
});

test("getCustomIdSuffix returns an empty string when only the prefix matches", () => {
  assert.equal(getCustomIdSuffix("rem_manage_edit:", "rem_manage_edit:"), "");
});
