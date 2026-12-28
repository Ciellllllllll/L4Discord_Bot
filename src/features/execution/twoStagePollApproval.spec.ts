import assert from "node:assert/strict";
import { handleExecutionFlowButton } from "./executionFlowEntry.js";

type PollRow = {
  id: string;
  guild_id: string;
  kind: string;
  status: string;
  message_id: string | null;
  state: string;
  state_revision: number;
  updated_at: Date;
};

function adminState(adminButtonFired: boolean): Record<string, unknown> {
  return {
    phase: "admin_pending",
    invoker_id: "invoker",
    target_id: "target",
    channel_id: "channel",
    precheck_message_id: null,
    poll1_message_id: "poll1",
    poll2_message_id: null,
    admin_message_id: "admin",
    votes_poll1: {},
    votes_poll2: {},
    poll1_deadline_ms: 0,
    poll2_deadline_ms: null,
    resolved_action: "kick",
    duration_seconds: null,
    admin_button_fired: adminButtonFired,
  };
}

function createDb(
  initialState: Record<string, unknown>,
  shouldFailUpdate?: (values: Record<string, unknown>) => boolean,
) {
  const row: PollRow = {
    id: "flow",
    guild_id: "guild",
    kind: "execution_flow",
    status: "open",
    message_id: null,
    state: JSON.stringify(initialState),
    state_revision: 0,
    updated_at: new Date(),
  };
  const updates: Array<Record<string, unknown>> = [];
  const db = {
    selectFrom(table: string) {
      assert.equal(table, "polls");
      const predicates: Array<[string, unknown]> = [];
      const query = {
        select() {
          return query;
        },
        where(column: string, _operator: string, value: unknown) {
          predicates.push([column, value]);
          return query;
        },
        async execute() {
          return [row];
        },
        async executeTakeFirst() {
          const matches = predicates.every(([column, value]) => (row as Record<string, unknown>)[column] === value);
          return matches ? { ...row } : undefined;
        },
      };
      return query;
    },
    updateTable(table: string) {
      assert.equal(table, "polls");
      let values: Record<string, unknown> = {};
      const predicates: Array<[string, unknown]> = [];
      const query = {
        set(next: Record<string, unknown>) {
          values = next;
          return query;
        },
        where(column: string, _operator: string, value: unknown) {
          predicates.push([column, value]);
          return query;
        },
        async executeTakeFirst() {
          updates.push(values);
          if (shouldFailUpdate?.(values)) throw new Error("database unavailable");
          const matches = predicates.every(([column, value]) => (row as Record<string, unknown>)[column] === value);
          if (!matches) return { numUpdatedRows: 0n };
          Object.assign(row, values);
          return { numUpdatedRows: 1n };
        },
      };
      return query;
    },
  };
  return { db, row, updates };
}

function createHarness(db: ReturnType<typeof createDb>["db"], action: "approve" | "deny") {
  const replies: string[] = [];
  const sent: unknown[] = [];
  const kicks: string[] = [];
  let uiUpdates = 0;
  const operator = {
    id: "operator",
    roles: { cache: { has: (id: string) => id === "admin" } },
    guild: { ownerId: "owner" },
    permissions: { has: () => false },
  };
  const target = {
    id: "target",
    kick: async (reason: string) => {
      kicks.push(reason);
    },
  };
  const interaction = {
    customId: `exec_approval:flow:${action}`,
    user: { id: "operator" },
    guildId: "guild",
    channelId: "channel",
    guild: {
      ownerId: "owner",
      members: { fetch: async (id: string) => (id === "operator" ? operator : target) },
    },
    channel: {
      isTextBased: () => true,
      send: async (payload: unknown) => {
        sent.push(payload);
        return { id: `sent-${sent.length}`, delete: async () => undefined };
      },
      messages: { fetch: async () => null },
    },
    reply: async ({ content }: { content: string }) => {
      replies.push(content);
    },
    update: async () => {
      uiUpdates += 1;
    },
  };
  const ctx = {
    db,
    client: { channels: { fetch: async () => interaction.channel } },
    config: { ADMIN_ROLE_ID: "admin", OWNER_ID: "owner", EXEC_VOTE_SECONDS: 60, EXEC_ADMIN_WAIT_SECONDS: 60 },
    log: { warn: () => undefined, error: () => undefined, info: () => undefined },
  };
  return { ctx, interaction, replies, sent, kicks, uiUpdates: () => uiUpdates };
}

{
  const { db, row } = createDb(adminState(false));
  const harness = createHarness(db, "approve");
  await handleExecutionFlowButton(harness.interaction as never, harness.ctx as never);
  assert.equal(harness.kicks.length, 1, "承認で処罰を1回実行する");
  assert.equal(row.status, "completed");
  assert.equal(JSON.parse(row.state).phase, "completed");
  assert.equal(row.state_revision, 2);
  assert.equal(harness.uiUpdates(), 1, "成功したら承認メッセージのボタンを無効化する");
}

{
  const { db, row } = createDb(adminState(false), (values) => values.status === "completed" || values.status === "cancelled");
  const harness = createHarness(db, "approve");
  await handleExecutionFlowButton(harness.interaction as never, harness.ctx as never);
  assert.equal(harness.kicks.length, 1);
  assert.equal(row.status, "open", "処罰後の保存失敗ではフローを閉じない");
  assert.equal(JSON.parse(row.state).admin_button_fired, true, "処罰後の保存失敗では承認の権利を戻さない");
  assert.equal(row.state_revision, 1);
  assert.equal(harness.replies.length, 1);
  assert.ok(harness.replies[0]?.includes("再試行できません"), "処罰後の保存失敗では再試行を案内しない");
  assert.ok(harness.replies[0]?.includes("処罰"));
  assert.equal(harness.uiUpdates(), 0, "保存に失敗したら終端表示に更新しない");

  await handleExecutionFlowButton(harness.interaction as never, harness.ctx as never);
  assert.equal(harness.kicks.length, 1, "押し直しても処罰を二重に実行しない");
  assert.equal(harness.replies[1], "すでに処理済みです。");
}

{
  let failTerminal = true;
  const { db, row } = createDb(adminState(false), (values) => failTerminal && values.status === "cancelled");
  const harness = createHarness(db, "deny");
  await handleExecutionFlowButton(harness.interaction as never, harness.ctx as never);
  assert.equal(harness.replies.length, 1);
  assert.equal(harness.replies[0], "状態の保存に失敗しました。再試行してください。");
  assert.equal(row.status, "open");
  assert.equal(JSON.parse(row.state).admin_button_fired, false, "却下時の保存失敗では承認の権利を戻す");
  assert.equal(row.state_revision, 2, "権利を戻してもrevisionは巻き戻さない");
  assert.equal(harness.sent.length, 0, "保存に失敗したら却下通知を送らない");

  failTerminal = false;
  await handleExecutionFlowButton(harness.interaction as never, harness.ctx as never);
  assert.equal(row.status, "cancelled", "押し直した却下が反映される");
  assert.equal(JSON.parse(row.state).phase, "cancelled");
  assert.equal(row.state_revision, 4);
  assert.equal(harness.sent.length, 1, "却下通知を1回送る");
  assert.equal(harness.uiUpdates(), 1);
}

{
  const failUpdate = (values: Record<string, unknown>): boolean => {
    if (values.status === "cancelled" || values.status === "completed") return true;
    if (typeof values.state !== "string") return false;
    return JSON.parse(values.state).admin_button_fired === false;
  };
  const { db, row } = createDb(adminState(false), failUpdate);
  const harness = createHarness(db, "deny");
  await handleExecutionFlowButton(harness.interaction as never, harness.ctx as never);
  assert.equal(harness.replies.length, 1);
  assert.ok(harness.replies[0]?.includes("再試行できない"), "権利も戻せない場合は再試行を案内しない");
  assert.equal(harness.replies[0]?.includes("再試行してください"), false);
  assert.equal(row.status, "open");
  assert.equal(JSON.parse(row.state).admin_button_fired, true);

  await handleExecutionFlowButton(harness.interaction as never, harness.ctx as never);
  assert.equal(harness.replies[1], "すでに処理済みです。");
  assert.equal(harness.kicks.length, 0);
}

console.log("twoStagePollApproval.spec.ts: all assertions passed");
