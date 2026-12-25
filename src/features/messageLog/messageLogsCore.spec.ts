import assert from "node:assert/strict";
import test from "node:test";
import { isRealMessageEdit } from "./messageLogsCore.js";

test("isRealMessageEdit skips embed resolution after post", () => {
  const oldMessage = { partial: false, editedTimestamp: null };
  const newMessage = { editedTimestamp: null };

  assert.equal(isRealMessageEdit(oldMessage, newMessage), false);
});

test("isRealMessageEdit skips embed update after an earlier edit with the same timestamp", () => {
  const oldMessage = { partial: false, editedTimestamp: 1_700_000_000_000 };
  const newMessage = { editedTimestamp: 1_700_000_000_000 };

  assert.equal(isRealMessageEdit(oldMessage, newMessage), false);
});

test("isRealMessageEdit logs a real edit", () => {
  const oldMessage = { partial: false, editedTimestamp: null };
  const newMessage = { editedTimestamp: 1_700_000_000_000 };

  assert.equal(isRealMessageEdit(oldMessage, newMessage), true);
});

test("isRealMessageEdit logs a partial old message with an edited timestamp", () => {
  const oldMessage = { partial: true, editedTimestamp: null };
  const newMessage = { editedTimestamp: 1_700_000_000_000 };

  assert.equal(isRealMessageEdit(oldMessage, newMessage), true);
});

test("isRealMessageEdit skips a partial old message without an edited timestamp", () => {
  const oldMessage = { partial: true, editedTimestamp: null };
  const newMessage = { editedTimestamp: null };

  assert.equal(isRealMessageEdit(oldMessage, newMessage), false);
});
