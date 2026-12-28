import assert from "node:assert/strict";
import { test } from "node:test";
import {
  pendingUserReplyButtons,
  startPendingModmailTicketCleanup,
  stopPendingModmailTicketCleanup,
} from "./modmailSessions.js";

const PENDING_USER_REPLY_BUTTON_TTL_MS = 30 * 60 * 1000;

function entriesOfPendingUserReplyButtons(): Map<string, unknown> {
  return (pendingUserReplyButtons as unknown as { entries: Map<string, unknown> }).entries;
}

test("pendingUserReplyButtons keeps an entry during its TTL and removes it after expiry", (t) => {
  let now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const key = "ticket-1:user-1:nonce-1";
  const ref = {
    channel_id: "dm-channel-1",
    message_id: "dm-message-1",
    custom_id: "mm_urep:ticket-1.user-1.nonce-1",
  };
  pendingUserReplyButtons.set(key, ref);
  t.after(() => pendingUserReplyButtons.delete(key));

  now += PENDING_USER_REPLY_BUTTON_TTL_MS;
  assert.deepEqual(pendingUserReplyButtons.get(key), ref);
  assert.equal(entriesOfPendingUserReplyButtons().has(key), true);

  now += 1;
  assert.equal(pendingUserReplyButtons.get(key), null);
  assert.equal(entriesOfPendingUserReplyButtons().has(key), false);
});

test("expired pendingUserReplyButtons entries are removed by the next write", (t) => {
  let now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const expiredKey = "ticket-2:user-2:nonce-2";
  const freshKey = "ticket-3:user-3:nonce-3";
  const ref = {
    channel_id: "dm-channel-2",
    message_id: "dm-message-2",
    custom_id: "mm_urep:ticket-2.user-2.nonce-2",
  };
  pendingUserReplyButtons.set(expiredKey, ref);
  t.after(() => {
    pendingUserReplyButtons.delete(expiredKey);
    pendingUserReplyButtons.delete(freshKey);
  });

  now += PENDING_USER_REPLY_BUTTON_TTL_MS + 1;
  pendingUserReplyButtons.set(freshKey, { ...ref, custom_id: "mm_urep:ticket-3.user-3.nonce-3" });
  assert.equal(entriesOfPendingUserReplyButtons().has(expiredKey), false);
  assert.equal(entriesOfPendingUserReplyButtons().has(freshKey), true);
});

test("expired pendingUserReplyButtons entries are removed by the periodic cleanup", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 2_000_000_000_000 });
  const key = "ticket-4:user-4:nonce-4";
  pendingUserReplyButtons.set(key, {
    channel_id: "dm-channel-2",
    message_id: "dm-message-2",
    custom_id: "mm_urep:ticket-4.user-4.nonce-4",
  });
  startPendingModmailTicketCleanup();
  try {
    t.mock.timers.tick(PENDING_USER_REPLY_BUTTON_TTL_MS + 60 * 1000);
    assert.equal(entriesOfPendingUserReplyButtons().has(key), false);
  } finally {
    stopPendingModmailTicketCleanup();
    pendingUserReplyButtons.delete(key);
  }
});
