import assert from "node:assert/strict";
import { test } from "node:test";
import { warmGuildMembersCacheInBackground } from "./clientReadyHandler.js";

test("warmGuildMembersCacheInBackground fetches members without rejecting on failure and logs result", async () => {
  const infos: unknown[][] = [];
  const warns: unknown[][] = [];
  const log = {
    info: (...args: unknown[]) => {
      infos.push(args);
    },
    warn: (...args: unknown[]) => {
      warns.push(args);
    },
  };

  // 成功時: 取得した人数を info ログに残す。
  await warmGuildMembersCacheInBackground(
    {
      id: "guild-1",
      members: {
        fetch: async () => ({ size: 120 }),
      },
    } as never,
    log as never,
  );
  assert.equal(infos.length, 1);
  assert.equal(warns.length, 0);

  // 失敗時: 例外を外へ出さず warn ログに残す。
  await warmGuildMembersCacheInBackground(
    {
      id: "guild-1",
      members: {
        fetch: async () => {
          throw new Error("gateway chunk timeout");
        },
      },
    } as never,
    log as never,
  );
  assert.equal(warns.length, 1);
});
