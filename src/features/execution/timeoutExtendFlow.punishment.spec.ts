import assert from "node:assert/strict";
import { test } from "node:test";
import type { ButtonInteraction } from "discord.js";
import { timeoutExtendOrchestrator } from "./timeoutExtendFlow.js";
import {
  releaseTimeoutExtendTarget,
  timeoutExtendTimers,
  type TimeoutExtendFlowDeps,
} from "./timeoutExtendFlowCore.js";
import { handleTimeoutExtendFlowButton } from "./timeoutExtendFlowEntry.js";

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

const FIXED_NOW_MS = 1_700_000_000_000;
const GUILD_ID = "guild-1";
const CHANNEL_ID = "channel-1";
const TARGET_ID = "target-1";
const OPERATOR_ID = "operator-1";

function asFake<T>(value: object): T {
  return value as never;
}

function createTePoll1State(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    phase: "poll1_pending",
    invoker_id: "invoker-1",
    target_id: TARGET_ID,
    channel_id: CHANNEL_ID,
    poll1_message_id: "poll1-msg",
    poll2_message_id: null,
    admin_message_id: null,
    votes_poll1: {},
    votes_poll2: {},
    poll1_deadline_ms: FIXED_NOW_MS + 60_000,
    poll2_deadline_ms: null,
    resolved_extend: null,
    duration_seconds: null,
    admin_button_fired: false,
    ...overrides,
  };
}

function createTeHarness(
  flowId: string,
  initialState: Record<string, unknown>,
  options: {
    operatorIsAdmin?: boolean;
    currentTimeoutUntil?: Date | null;
    targetFetchError?: Error;
    timeoutError?: Error;
  } = {},
) {
  const row: PollRow = {
    id: flowId,
    guild_id: GUILD_ID,
    kind: "timeout_extend_flow",
    status: "open",
    message_id: "poll1-msg",
    state: JSON.stringify(initialState),
    state_revision: 0,
    updated_at: new Date(FIXED_NOW_MS),
  };

  const sentMessages: Array<{ content?: string }> = [];
  const timeouts: Array<{ ms: number | null; reason: string }> = [];
  const fetchedMemberIds: string[] = [];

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
          const matches = predicates.every(
            ([column, value]) => (row as Record<string, unknown>)[column] === value,
          );
          return matches ? [{ ...row }] : [];
        },
        async executeTakeFirst() {
          const matches = predicates.every(
            ([column, value]) => (row as Record<string, unknown>)[column] === value,
          );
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
          const matches = predicates.every(
            ([column, value]) => (row as Record<string, unknown>)[column] === value,
          );
          if (!matches) {
            return { numUpdatedRows: 0n };
          }
          Object.assign(row, values);
          return { numUpdatedRows: 1n };
        },
      };
      return query;
    },
  };

  const channel = {
    id: CHANNEL_ID,
    isTextBased: () => true,
    isDMBased: () => false,
    send: async (payload: { content?: string }) => {
      sentMessages.push(payload);
      return { id: `sent-${sentMessages.length}`, delete: async () => undefined };
    },
    messages: {
      fetch: async (messageId: string) => ({
        id: messageId,
        edit: async () => undefined,
        delete: async () => undefined,
      }),
    },
  };

  const isAdminOperator = options.operatorIsAdmin ?? true;
  const targetMember = {
    id: TARGET_ID,
    communicationDisabledUntil: options.currentTimeoutUntil ?? null,
    timeout: async (ms: number | null, reason: string) => {
      if (options.timeoutError) {
        throw options.timeoutError;
      }
      timeouts.push({ ms, reason });
    },
  };

  const ctx = asFake<TimeoutExtendFlowDeps>({
    db,
    client: {
      channels: {
        fetch: async (id: string) => (id === CHANNEL_ID ? channel : null),
      },
    },
    config: {
      ADMIN_ROLE_ID: "admin-role-1",
      OWNER_ID: "owner-1",
      EXEC_VOTE_SECONDS: 60,
      TIMEOUT_EXTEND_ADMIN_WAIT_SECONDS: 60,
    },
    log: {
      warn: () => undefined,
      error: () => undefined,
      info: () => undefined,
    },
  });

  const makeVoteInteraction = (voterId: string, choice: string) => {
    const replies: string[] = [];
    const interaction = asFake<ButtonInteraction>({
      customId: `te_vote:${flowId}:${choice}`,
      user: { id: voterId, bot: false },
      guildId: GUILD_ID,
      channelId: CHANNEL_ID,
      channel,
      reply: async (payload: { content: string }) => {
        replies.push(payload.content);
      },
    });
    return { replies, interaction };
  };

  const makeApprovalInteraction = (action: "approve" | "deny", userId = OPERATOR_ID) => {
    const replies: string[] = [];
    let updates = 0;
    const interaction = asFake<ButtonInteraction>({
      customId: `te_approval:${flowId}:${action}`,
      user: { id: userId, bot: false },
      guildId: GUILD_ID,
      channelId: CHANNEL_ID,
      guild: {
        ownerId: "owner-1",
        members: {
          fetch: async (id: string) => {
            fetchedMemberIds.push(id);
            if (id === userId) {
              return {
                id: userId,
                guild: { ownerId: "owner-1" },
                roles: { cache: { has: (roleId: string) => isAdminOperator && roleId === "admin-role-1" } },
                permissions: { has: () => false },
              };
            }
            if (id === TARGET_ID) {
              if (options.targetFetchError) {
                throw options.targetFetchError;
              }
              return targetMember;
            }
            throw new Error(`unexpected member fetch: ${id}`);
          },
        },
      },
      channel,
      reply: async (payload: { content: string }) => {
        replies.push(payload.content);
      },
      update: async () => {
        updates += 1;
      },
    });
    return { replies, getUpdates: () => updates, interaction };
  };

  return {
    ctx,
    row,
    sentMessages,
    timeouts,
    fetchedMemberIds,
    makeVoteInteraction,
    makeApprovalInteraction,
  };
}

test("timeout extend flow adds duration onto remaining timeout when approved", async (t) => {
  const flowId = "te-extend-approve";
  t.mock.method(Date, "now", () => FIXED_NOW_MS);
  t.after(() => {
    timeoutExtendTimers.clearAll();
    releaseTimeoutExtendTarget(flowId);
  });

  // 残り10分（600_000ms）のタイムアウトに1時間（3_600_000ms）を加算する。
  const remainingMs = 600_000;
  const harness = createTeHarness(flowId, createTePoll1State(), {
    currentTimeoutUntil: new Date(FIXED_NOW_MS + remainingMs),
  });

  await handleTimeoutExtendFlowButton(harness.makeVoteInteraction("voter-1", "extend").interaction, harness.ctx);
  await timeoutExtendOrchestrator.transitionPoll1(harness.ctx, flowId, GUILD_ID);
  assert.equal((JSON.parse(harness.row.state) as { phase: string }).phase, "poll2_pending");

  await handleTimeoutExtendFlowButton(harness.makeVoteInteraction("voter-1", "s3600").interaction, harness.ctx);
  await timeoutExtendOrchestrator.transitionPoll2(harness.ctx, flowId, GUILD_ID);
  assert.equal((JSON.parse(harness.row.state) as { phase: string }).phase, "admin_pending");

  const approve = harness.makeApprovalInteraction("approve");
  await handleTimeoutExtendFlowButton(approve.interaction, harness.ctx);

  assert.deepEqual(harness.fetchedMemberIds, [OPERATOR_ID, TARGET_ID]);
  assert.equal(harness.timeouts.length, 1);
  assert.equal(harness.timeouts[0]?.ms, remainingMs + 3_600_000);
  assert.ok(harness.timeouts[0]?.reason.includes(`approved_by=${OPERATOR_ID}`));
  assert.equal(harness.row.status, "completed");
  assert.ok(harness.sentMessages.some((msg) => msg.content?.includes("延長") && msg.content.includes("1時間")));
  assert.equal(approve.getUpdates(), 1);
});

test("timeout extend flow clears timeout with null when release is approved", async (t) => {
  const flowId = "te-release-approve";
  t.mock.method(Date, "now", () => FIXED_NOW_MS);
  t.after(() => {
    timeoutExtendTimers.clearAll();
    releaseTimeoutExtendTarget(flowId);
  });

  const harness = createTeHarness(flowId, createTePoll1State(), {
    currentTimeoutUntil: new Date(FIXED_NOW_MS + 600_000),
  });

  await handleTimeoutExtendFlowButton(harness.makeVoteInteraction("voter-1", "release").interaction, harness.ctx);
  await timeoutExtendOrchestrator.transitionPoll1(harness.ctx, flowId, GUILD_ID);
  assert.equal((JSON.parse(harness.row.state) as { phase: string }).phase, "admin_pending");

  const approve = harness.makeApprovalInteraction("approve");
  await handleTimeoutExtendFlowButton(approve.interaction, harness.ctx);

  assert.deepEqual(harness.fetchedMemberIds, [OPERATOR_ID, TARGET_ID]);
  assert.equal(harness.timeouts.length, 1);
  assert.equal(harness.timeouts[0]?.ms, null);
  assert.ok(harness.timeouts[0]?.reason.includes(`approved_by=${OPERATOR_ID}`));
  assert.equal(harness.row.status, "completed");
  assert.ok(harness.sentMessages.some((msg) => msg.content?.includes("解除")));
});

test("timeout extend flow does not apply timeout when admin denies", async (t) => {
  const flowId = "te-deny";
  t.mock.method(Date, "now", () => FIXED_NOW_MS);
  t.after(() => {
    timeoutExtendTimers.clearAll();
    releaseTimeoutExtendTarget(flowId);
  });

  const harness = createTeHarness(
    flowId,
    createTePoll1State({
      phase: "admin_pending",
      resolved_extend: "extend",
      duration_seconds: 3600,
      admin_message_id: "admin-msg",
    }),
  );

  const deny = harness.makeApprovalInteraction("deny");
  await handleTimeoutExtendFlowButton(deny.interaction, harness.ctx);

  assert.equal(harness.timeouts.length, 0);
  assert.equal(harness.row.status, "cancelled");
  assert.equal((JSON.parse(harness.row.state) as { phase: string }).phase, "cancelled");
  assert.ok(harness.sentMessages.some((msg) => msg.content === "タイムアウト延長フローが非承認されたため、中止します。"));
});

test("timeout extend flow posts error and cancels flow when timeout application or member fetch fails", async (t) => {
  const applyFailId = "te-apply-fail";
  const fetchFailId = "te-fetch-fail";
  t.after(() => {
    timeoutExtendTimers.clearAll();
    releaseTimeoutExtendTarget(applyFailId);
    releaseTimeoutExtendTarget(fetchFailId);
  });

  const adminState = createTePoll1State({
    phase: "admin_pending",
    resolved_extend: "extend",
    duration_seconds: 3600,
    admin_message_id: "admin-msg",
  });

  const applyFail = createTeHarness(applyFailId, adminState, {
    timeoutError: new Error("Missing Permissions"),
  });
  await handleTimeoutExtendFlowButton(applyFail.makeApprovalInteraction("approve").interaction, applyFail.ctx);
  assert.equal(applyFail.row.status, "cancelled");
  assert.ok(
    applyFail.sentMessages.some((msg) => msg.content?.includes("タイムアウト処理の実行に失敗しました:") && msg.content.includes("Missing Permissions")),
  );

  const fetchFail = createTeHarness(fetchFailId, adminState, {
    targetFetchError: new Error("Unknown Member"),
  });
  await handleTimeoutExtendFlowButton(fetchFail.makeApprovalInteraction("approve").interaction, fetchFail.ctx);
  assert.equal(fetchFail.row.status, "cancelled");
  assert.ok(
    fetchFail.sentMessages.some((msg) => msg.content?.includes("対象メンバーが見つかりません")),
  );
});

test("timeout extend flow rejects approval and denial buttons from non-admin users", async (t) => {
  const flowId = "te-unauth";
  t.after(() => {
    timeoutExtendTimers.clearAll();
    releaseTimeoutExtendTarget(flowId);
  });

  const harness = createTeHarness(
    flowId,
    createTePoll1State({
      phase: "admin_pending",
      resolved_extend: "release",
      admin_message_id: "admin-msg",
    }),
    { operatorIsAdmin: false },
  );

  for (const action of ["approve", "deny"] as const) {
    const attempt = harness.makeApprovalInteraction(action, "regular-user");
    const handled = await handleTimeoutExtendFlowButton(attempt.interaction, harness.ctx);
    assert.equal(handled, true);
    assert.deepEqual(attempt.replies, ["管理者のみ操作できます。"]);
  }

  assert.equal(harness.timeouts.length, 0);
  assert.equal(harness.row.status, "open");
});
