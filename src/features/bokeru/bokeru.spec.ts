import assert from "node:assert/strict";
import { test } from "node:test";
import type { BokeruRound } from "./bokeruRepository.js";
import { finalizeBokeruRound, handleBokeruSlash, stopBokeruTimers } from "./bokeru.js";

type BokeruDeps = Parameters<typeof finalizeBokeruRound>[0];

const textOdai = { id: "t1", type: "text", text: "こんな校長先生は嫌だ" } as const;
const round: BokeruRound = {
  id: "r1",
  guild_id: "g1",
  channel_id: "c1",
  message_id: "m1",
  odai: textOdai,
  status: "closed",
  closes_at: new Date(1_700_000_000_000),
};
const resultRow = {
  round_id: "r1",
  id: "a1",
  user_id: "u1",
  text: "ボケ",
  ai_score: 50,
  ai_comment: null,
  final_score: 60,
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 関数の完了を待たずにマイクロタスクを片付ける
async function flush() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function createContext(options: {
  edit: () => Promise<unknown>;
  send: () => Promise<unknown>;
  events?: string[];
}) {
  const warnings: Array<{ args: unknown[] }> = [];
  const events = options.events ?? [];
  const payloads: unknown[] = [];
  const channel = {
    isSendable: () => true,
    messages: {
      edit: (messageId: string, payload: unknown) => {
        events.push(`edit:start:${messageId}`);
        payloads.push(payload);
        return options.edit();
      },
    },
    send: (payload: unknown) => {
      events.push("send:start");
      payloads.push(payload);
      return options.send();
    },
  };
  const pool = {
    query: async (sql: string) => {
      if (sql.includes("WITH closed AS")) {
        events.push("query:close");
        return { rows: [resultRow] };
      }
      if (sql.includes("FROM bokeru_rounds WHERE id = $1")) {
        events.push("query:get");
        return { rows: [round] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const ctx = {
    config: {},
    log: {
      warn: (...args: unknown[]) => warnings.push({ args }),
      error: (...args: unknown[]) => warnings.push({ args }),
    },
    client: {
      channels: {
        fetch: async () => channel,
      },
    },
    mainPgPool: pool,
  } as unknown as BokeruDeps;
  return { ctx, events, warnings, payloads };
}

test("finalizeBokeruRound sends results while the prompt edit is still pending and awaits both", async () => {
  const edit = deferred();
  const send = deferred();
  const { ctx, events, payloads } = createContext({
    edit: () => edit.promise,
    send: () => send.promise,
  });
  let settled = false;
  const promise = finalizeBokeruRound(ctx, "r1").then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );

  await flush();
  assert.ok(events.indexOf("query:close") < events.indexOf("send:start"));
  assert.equal(events.filter((event) => event === "send:start").length, 1);
  assert.ok(events.includes("edit:start:m1"));
  assert.ok(JSON.stringify(payloads[0]).includes("締め切りました"));
  assert.ok(JSON.stringify(payloads[1]).includes("Bokeru 結果発表"));
  assert.equal(settled, false);

  edit.resolve();
  await flush();
  assert.equal(settled, false);

  send.resolve();
  await promise;
  assert.equal(settled, true);
});

test("finalizeBokeruRound still sends results and resolves when the edit fails", async () => {
  const editError = new Error("edit failed");
  const { ctx, events, warnings } = createContext({
    edit: () => Promise.reject(editError),
    send: () => Promise.resolve(),
  });

  await finalizeBokeruRound(ctx, "r1");
  assert.equal(events.filter((event) => event === "send:start").length, 1);
  assert.ok(warnings.some(({ args }) => args.includes("bokeru: failed to close odai message")));
});

test("finalizeBokeruRound rejects with the send error only after the edit attempt settles", async (t) => {
  const edit = deferred();
  const send = deferred();
  const sendError = new Error("send failed");
  const { ctx, events } = createContext({
    edit: () => edit.promise,
    send: () => send.promise,
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  // 途中の検証に失敗しても、後のテストに影響しないよう必ず解除する
  t.after(() => process.off("unhandledRejection", onUnhandled));

  let rejected: unknown;
  const promise = finalizeBokeruRound(ctx, "r1").catch((err: unknown) => {
    rejected = err;
  });
  await flush();
  send.reject(sendError);
  await flush();
  assert.equal(rejected, undefined);
  assert.deepEqual(unhandled, []);

  edit.resolve();
  await promise;
  assert.equal(rejected, sendError);
  assert.equal(events.filter((event) => event === "send:start").length, 1);
});

test("handleBokeruSlash uses the configured thread and notify role", async (t) => {
  t.after(() => stopBokeruTimers());
  const customThreadId = "987654321098765432";
  const customRoleId = "123456789012345678";
  const replies: unknown[] = [];
  const followUps: unknown[] = [];
  const queries: string[] = [];
  let deferred = false;
  const pool = {
    query: async (sql: string) => {
      queries.push(sql);
      if (sql.includes("SELECT id FROM bokeru_rounds")) return { rowCount: 0, rows: [] };
      if (sql.includes("SELECT odai_id, count(*)")) return { rowCount: 0, rows: [] };
      if (sql.includes("INSERT INTO bokeru_rounds")) return { rowCount: 1, rows: [] };
      if (sql.includes("UPDATE bokeru_rounds SET message_id")) return { rowCount: 1, rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const ctx = {
    config: {
      BOKETE_THREAD_ID: customThreadId,
      BOKERU_NOTIFY_ROLE_ID: customRoleId,
    },
    log: {
      warn: () => undefined,
      error: () => undefined,
    },
    client: {},
    mainPgPool: pool,
  } as unknown as BokeruDeps;
  const makeInteraction = (channelId: string) => ({
    channelId,
    guildId: "guild-1",
    options: { getSubcommand: () => "start" },
    deferReply: async () => {
      deferred = true;
    },
    reply: async (payload: unknown) => {
      replies.push(payload);
    },
    editReply: async (payload: unknown) => {
      replies.push(payload);
      return { id: "message-1" };
    },
    followUp: async (payload: unknown) => {
      followUps.push(payload);
    },
  }) as unknown as Parameters<typeof handleBokeruSlash>[0];

  await handleBokeruSlash(makeInteraction("1530637445765398578"), ctx);
  assert.equal(deferred, false);
  assert.equal(queries.length, 0);
  assert.ok(JSON.stringify(replies).includes("このコマンドは指定スレッドでのみ利用できます。"));

  replies.length = 0;
  await handleBokeruSlash(makeInteraction(customThreadId), ctx);
  assert.equal(deferred, true);
  assert.equal(queries.some((sql) => sql.includes("INSERT INTO bokeru_rounds")), true);
  assert.deepEqual(followUps, [{
    content: `<@&${customRoleId}> 新しいお題が出ました。`,
    allowedMentions: { roles: [customRoleId] },
  }]);
});
