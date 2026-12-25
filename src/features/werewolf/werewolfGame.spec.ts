import assert from "node:assert/strict";
import { test } from "node:test";
import { handleWerewolfStringSelect } from "./werewolfGame.js";
import { createInitialWerewolfState } from "./werewolfState.js";

test("seer can inspect only one player per night but can resend the same result", async () => {
  // 人狼が未行動の夜を用意する。
  let state = JSON.stringify({
    ...createInitialWerewolfState({ channelId: "channel1", hostId: "host1" }),
    phase: "night",
    players: [
      { userId: "wolf1", role: "werewolf", alive: true },
      { userId: "seer1", role: "seer", alive: true },
      { userId: "villager1", role: "villager", alive: true },
    ],
    rolePrivateThreadIds: { werewolf: "thread-wolf", seer: "thread-seer" },
  });
  const select = {
    select: () => select,
    where: () => select,
    executeTakeFirst: async () => ({ id: "game1", guild_id: "guild1", state }),
  };
  const db = {
    selectFrom: () => select,
    updateTable: () => ({
      set: (values: { state: string }) => ({
        where: () => ({
          execute: async () => {
            state = values.state;
          },
        }),
      }),
    }),
  };

  // 占い師が対象を選ぶ操作を行い、スレッドへ送られた結果だけを集める。
  const results: string[] = [];
  const inspect = (targetUserId: string) => handleWerewolfStringSelect({
    customId: "wws:night:seer:game1",
    guildId: "guild1",
    channelId: "thread-seer",
    user: { id: "seer1" },
    values: [targetUserId],
    reply: async () => undefined,
    channel: { send: async (payload: unknown) => results.push(JSON.stringify(payload)) },
  } as never, { db } as never);

  await inspect("villager1");
  await inspect("wolf1");
  assert.equal(results.length, 1);
  assert.match(results[0]!, /villager1/);

  await inspect("villager1");
  assert.equal(results.length, 2);
  assert.match(results[1]!, /villager1/);
  assert.deepEqual(JSON.parse(state).nightActions.inspect, { seer1: "villager1" });
});
