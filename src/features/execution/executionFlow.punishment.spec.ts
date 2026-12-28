import assert from "node:assert/strict";
import { test } from "node:test";
import type { ButtonInteraction } from "discord.js";
import { executionOrchestrator, releaseExecutionTarget } from "./executionFlow.js";
import { executionTimers, type ExecutionFlowDeps } from "./executionFlowCore.js";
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

const FIXED_NOW_MS = 1_700_000_000_000;
const GUILD_ID = "guild-1";
const CHANNEL_ID = "channel-1";
const TARGET_ID = "target-1";
const OPERATOR_ID = "operator-1";

function asFake<T>(value: object): T {
  return value as never;
}

function createPoll1State(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    phase: "poll1_pending",
    invoker_id: "invoker-1",
    target_id: TARGET_ID,
    channel_id: CHANNEL_ID,
    precheck_message_id: null,
    poll1_message_id: "poll1-msg",
    poll2_message_id: null,
    admin_message_id: null,
    votes_poll1: {},
    votes_poll2: {},
    poll1_deadline_ms: FIXED_NOW_MS + 60_000,
    poll2_deadline_ms: null,
    resolved_action: null,
    duration_seconds: null,
    admin_button_fired: false,
    ...overrides,
  };
}

function createFlowHarness(
  flowId: string,
  initialState: Record<string, unknown>,
  options: {
    operatorIsAdmin?: boolean;
    targetFetchError?: Error;
    kickError?: Error;
    banError?: Error;
    timeoutError?: Error;
  } = {},
) {
  const row: PollRow = {
    id: flowId,
    guild_id: GUILD_ID,
    kind: "execution_flow",
    status: "open",
    message_id: "poll1-msg",
    state: JSON.stringify(initialState),
    state_revision: 0,
    updated_at: new Date(FIXED_NOW_MS),
  };

  const sentMessages: Array<{ content?: string; components?: unknown[] }> = [];
  const editedMessages: Array<{ id: string; payload: unknown }> = [];
  const kicks: string[] = [];
  const bans: Array<{ reason?: string; deleteMessageSeconds?: number }> = [];
  const timeouts: Array<{ ms: number; reason: string }> = [];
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
    send: async (payload: { content?: string; components?: unknown[] }) => {
      sentMessages.push(payload);
      return { id: `sent-${sentMessages.length}`, delete: async () => undefined };
    },
    messages: {
      fetch: async (messageId: string) => ({
        id: messageId,
        edit: async (payload: unknown) => {
          editedMessages.push({ id: messageId, payload });
        },
        delete: async () => undefined,
      }),
    },
  };

  const isAdminOperator = options.operatorIsAdmin ?? true;
  const operatorMember = {
    id: OPERATOR_ID,
    guild: { ownerId: "owner-1" },
    roles: { cache: { has: (id: string) => isAdminOperator && id === "admin-role-1" } },
    permissions: { has: () => false },
  };
  const targetMember = {
    id: TARGET_ID,
    kick: async (reason: string) => {
      if (options.kickError) {
        throw options.kickError;
      }
      kicks.push(reason);
    },
    ban: async (banOptions: { reason?: string; deleteMessageSeconds?: number }) => {
      if (options.banError) {
        throw options.banError;
      }
      bans.push(banOptions);
    },
    timeout: async (ms: number, reason: string) => {
      if (options.timeoutError) {
        throw options.timeoutError;
      }
      timeouts.push({ ms, reason });
    },
  };

  const ctx = asFake<ExecutionFlowDeps>({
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
      EXEC_ADMIN_WAIT_SECONDS: 60,
    },
    log: {
      warn: () => undefined,
      error: () => undefined,
      info: () => undefined,
    },
  });

  const makeVoteInteraction = (
    voterId: string,
    choice: string,
    overrides: { guildId?: string; channelId?: string; bot?: boolean } = {},
  ) => {
    const replies: string[] = [];
    const interaction = asFake<ButtonInteraction>({
      customId: `exec_vote:${flowId}:${choice}`,
      user: { id: voterId, bot: overrides.bot ?? false },
      guildId: overrides.guildId ?? GUILD_ID,
      channelId: overrides.channelId ?? CHANNEL_ID,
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
      customId: `exec_approval:${flowId}:${action}`,
      user: { id: userId, bot: false },
      guildId: GUILD_ID,
      channelId: CHANNEL_ID,
      guild: {
        ownerId: "owner-1",
        members: {
          fetch: async (id: string) => {
            fetchedMemberIds.push(id);
            if (id === userId) {
              return { ...operatorMember, id: userId };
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
    editedMessages,
    kicks,
    bans,
    timeouts,
    fetchedMemberIds,
    makeVoteInteraction,
    makeApprovalInteraction,
  };
}

test("execution flow executes kick with audit reason containing approver after poll approval", async (t) => {
  const flowId = "flow-kick-approve";
  t.mock.method(Date, "now", () => FIXED_NOW_MS);
  t.after(() => {
    executionTimers.clearAll();
    releaseExecutionTarget(flowId);
  });

  const harness = createFlowHarness(flowId, createPoll1State());

  const vote = harness.makeVoteInteraction("voter-1", "2");
  assert.equal(await handleExecutionFlowButton(vote.interaction, harness.ctx), true);
  assert.deepEqual(vote.replies, ["投票しました。"]);

  await executionOrchestrator.transitionPoll1(harness.ctx, flowId, GUILD_ID);
  const afterPoll1 = JSON.parse(harness.row.state) as { phase: string; resolved_action: string };
  assert.equal(afterPoll1.phase, "admin_pending");
  assert.equal(afterPoll1.resolved_action, "kick");
  assert.ok(harness.sentMessages.some((msg) => msg.content?.includes("処刑の最終承認")));

  const approve = harness.makeApprovalInteraction("approve");
  assert.equal(await handleExecutionFlowButton(approve.interaction, harness.ctx), true);

  assert.deepEqual(harness.fetchedMemberIds, [OPERATOR_ID, TARGET_ID]);
  assert.equal(harness.kicks.length, 1);
  assert.ok(harness.kicks[0]!.includes(`approved_by=${OPERATOR_ID}`));
  assert.ok(harness.kicks[0]!.includes("キック"));
  assert.equal(harness.row.status, "completed");
  assert.equal((JSON.parse(harness.row.state) as { phase: string }).phase, "completed");
  assert.ok(harness.sentMessages.some((msg) => msg.content?.includes("キック") && msg.content.includes("処刑しました")));
  assert.equal(approve.getUpdates(), 1);
});

test("execution flow executes ban with deleteMessageSeconds=0 and audit reason containing approver", async (t) => {
  const flowId = "flow-ban-approve";
  t.mock.method(Date, "now", () => FIXED_NOW_MS);
  t.after(() => {
    executionTimers.clearAll();
    releaseExecutionTarget(flowId);
  });

  const harness = createFlowHarness(flowId, createPoll1State());

  const vote = harness.makeVoteInteraction("voter-1", "3");
  assert.equal(await handleExecutionFlowButton(vote.interaction, harness.ctx), true);
  assert.deepEqual(vote.replies, ["投票しました。"]);

  await executionOrchestrator.transitionPoll1(harness.ctx, flowId, GUILD_ID);
  const afterPoll1 = JSON.parse(harness.row.state) as { phase: string; resolved_action: string };
  assert.equal(afterPoll1.phase, "admin_pending");
  assert.equal(afterPoll1.resolved_action, "ban");

  const approve = harness.makeApprovalInteraction("approve");
  assert.equal(await handleExecutionFlowButton(approve.interaction, harness.ctx), true);

  assert.deepEqual(harness.fetchedMemberIds, [OPERATOR_ID, TARGET_ID]);
  assert.equal(harness.bans.length, 1);
  assert.equal(harness.bans[0]?.deleteMessageSeconds, 0);
  assert.ok(harness.bans[0]?.reason?.includes(`approved_by=${OPERATOR_ID}`));
  assert.ok(harness.bans[0]?.reason?.includes("BAN"));
  assert.equal(harness.row.status, "completed");
  assert.ok(harness.sentMessages.some((msg) => msg.content?.includes("BAN") && msg.content.includes("処刑しました")));
});

test("execution flow executes timeout punishment across two poll stages when approved", async (t) => {
  const flowId = "flow-timeout-approve";
  t.mock.method(Date, "now", () => FIXED_NOW_MS);
  t.after(() => {
    executionTimers.clearAll();
    releaseExecutionTarget(flowId);
  });

  const harness = createFlowHarness(flowId, createPoll1State());

  const poll1Vote = harness.makeVoteInteraction("voter-1", "1");
  await handleExecutionFlowButton(poll1Vote.interaction, harness.ctx);
  await executionOrchestrator.transitionPoll1(harness.ctx, flowId, GUILD_ID);
  assert.equal((JSON.parse(harness.row.state) as { phase: string }).phase, "poll2_pending");

  const poll2Vote = harness.makeVoteInteraction("voter-1", "2");
  await handleExecutionFlowButton(poll2Vote.interaction, harness.ctx);
  assert.deepEqual(poll2Vote.replies, ["投票しました。"]);

  await executionOrchestrator.transitionPoll2(harness.ctx, flowId, GUILD_ID);
  const afterPoll2 = JSON.parse(harness.row.state) as { phase: string; duration_seconds: number };
  assert.equal(afterPoll2.phase, "admin_pending");
  assert.equal(afterPoll2.duration_seconds, 3600);

  const approve = harness.makeApprovalInteraction("approve");
  await handleExecutionFlowButton(approve.interaction, harness.ctx);

  assert.deepEqual(harness.fetchedMemberIds, [OPERATOR_ID, TARGET_ID]);
  assert.equal(harness.timeouts.length, 1);
  assert.equal(harness.timeouts[0]?.ms, 3_600_000);
  assert.ok(harness.timeouts[0]?.reason.includes(`approved_by=${OPERATOR_ID}`));
  assert.equal(harness.row.status, "completed");
  assert.ok(harness.sentMessages.some((msg) => msg.content?.includes("タイムアウト") && msg.content.includes("処刑しました")));
});

test("execution flow rejects votes after deadline and votes from another channel or guild", async (t) => {
  const expiredId = "flow-vote-expired";
  const wrongPlaceId = "flow-vote-wrong-place";
  t.mock.method(Date, "now", () => FIXED_NOW_MS);
  t.after(() => {
    executionTimers.clearAll();
    releaseExecutionTarget(expiredId);
    releaseExecutionTarget(wrongPlaceId);
  });

  const expiredHarness = createFlowHarness(
    expiredId,
    createPoll1State({ poll1_deadline_ms: FIXED_NOW_MS - 1 }),
  );
  const lateVote = expiredHarness.makeVoteInteraction("voter-1", "2");
  await handleExecutionFlowButton(lateVote.interaction, expiredHarness.ctx);
  assert.deepEqual(lateVote.replies, ["締切を過ぎています。"]);
  assert.deepEqual((JSON.parse(expiredHarness.row.state) as { votes_poll1: Record<string, string> }).votes_poll1, {});

  const wrongPlaceHarness = createFlowHarness(wrongPlaceId, createPoll1State());
  const wrongChannelVote = wrongPlaceHarness.makeVoteInteraction("voter-1", "2", { channelId: "other-channel" });
  await handleExecutionFlowButton(wrongChannelVote.interaction, wrongPlaceHarness.ctx);
  assert.deepEqual(wrongChannelVote.replies, ["このチャンネルでは投票できません。"]);

  const wrongGuildVote = wrongPlaceHarness.makeVoteInteraction("voter-2", "2", { guildId: "other-guild" });
  await handleExecutionFlowButton(wrongGuildVote.interaction, wrongPlaceHarness.ctx);
  assert.deepEqual(wrongGuildVote.replies, ["このチャンネルでは投票できません。"]);

  assert.deepEqual((JSON.parse(wrongPlaceHarness.row.state) as { votes_poll1: Record<string, string> }).votes_poll1, {});
});

test("execution flow does not execute punishment when admin denies or poll ends in a tie", async (t) => {
  const denyFlowId = "flow-deny";
  const tieFlowId = "flow-tie";
  t.mock.method(Date, "now", () => FIXED_NOW_MS);
  t.after(() => {
    executionTimers.clearAll();
    releaseExecutionTarget(denyFlowId);
    releaseExecutionTarget(tieFlowId);
  });

  // 管理者による否決
  const denyHarness = createFlowHarness(denyFlowId, createPoll1State());
  const vote = denyHarness.makeVoteInteraction("voter-1", "2");
  await handleExecutionFlowButton(vote.interaction, denyHarness.ctx);
  await executionOrchestrator.transitionPoll1(denyHarness.ctx, denyFlowId, GUILD_ID);

  const deny = denyHarness.makeApprovalInteraction("deny");
  await handleExecutionFlowButton(deny.interaction, denyHarness.ctx);

  assert.equal(denyHarness.kicks.length, 0);
  assert.equal(denyHarness.bans.length, 0);
  assert.equal(denyHarness.row.status, "cancelled");
  assert.equal((JSON.parse(denyHarness.row.state) as { phase: string }).phase, "cancelled");
  assert.ok(denyHarness.sentMessages.some((msg) => msg.content === "処刑が非承認されたため、中止します"));

  // 同票で最多票が確定しない場合
  const tieHarness = createFlowHarness(tieFlowId, createPoll1State());
  await handleExecutionFlowButton(tieHarness.makeVoteInteraction("voter-1", "2").interaction, tieHarness.ctx);
  await handleExecutionFlowButton(tieHarness.makeVoteInteraction("voter-2", "3").interaction, tieHarness.ctx);
  await executionOrchestrator.transitionPoll1(tieHarness.ctx, tieFlowId, GUILD_ID);

  assert.equal(tieHarness.kicks.length, 0);
  assert.equal(tieHarness.bans.length, 0);
  assert.equal(tieHarness.row.status, "cancelled");
  assert.equal((JSON.parse(tieHarness.row.state) as { phase: string }).phase, "cancelled");
  assert.equal(tieHarness.sentMessages.length, 0);
  assert.ok(JSON.stringify(tieHarness.editedMessages).includes("最多票が確定しませんでした"));
});

test("execution flow posts failure message and cancels flow when punishment execution or member fetch fails", async (t) => {
  const kickFailId = "flow-kick-fail";
  const missingMemberId = "flow-member-missing";
  t.after(() => {
    executionTimers.clearAll();
    releaseExecutionTarget(kickFailId);
    releaseExecutionTarget(missingMemberId);
  });

  const adminPendingState = createPoll1State({
    phase: "admin_pending",
    resolved_action: "kick",
    admin_message_id: "admin-msg",
  });

  const kickFail = createFlowHarness(kickFailId, adminPendingState, {
    kickError: new Error("Missing Permissions"),
  });
  const kickApprove = kickFail.makeApprovalInteraction("approve");
  await handleExecutionFlowButton(kickApprove.interaction, kickFail.ctx);

  assert.equal(kickFail.row.status, "cancelled");
  assert.equal((JSON.parse(kickFail.row.state) as { phase: string }).phase, "cancelled");
  assert.ok(
    kickFail.sentMessages.some((msg) => msg.content?.includes("処刑の実行に失敗しました:") && msg.content.includes("Missing Permissions")),
  );

  const missingMember = createFlowHarness(missingMemberId, adminPendingState, {
    targetFetchError: new Error("Unknown Member"),
  });
  const missingApprove = missingMember.makeApprovalInteraction("approve");
  await handleExecutionFlowButton(missingApprove.interaction, missingMember.ctx);

  assert.equal(missingMember.row.status, "cancelled");
  assert.equal((JSON.parse(missingMember.row.state) as { phase: string }).phase, "cancelled");
  assert.ok(
    missingMember.sentMessages.some((msg) => msg.content?.includes("対象メンバーが見つかりません")),
  );
});

test("execution flow rejects approval and denial buttons from non-admin users", async (t) => {
  const flowId = "flow-unauth";
  t.after(() => {
    executionTimers.clearAll();
    releaseExecutionTarget(flowId);
  });

  const harness = createFlowHarness(
    flowId,
    createPoll1State({
      phase: "admin_pending",
      resolved_action: "kick",
      admin_message_id: "admin-msg",
    }),
    { operatorIsAdmin: false },
  );

  for (const action of ["approve", "deny"] as const) {
    const attempt = harness.makeApprovalInteraction(action, "regular-user");
    const handled = await handleExecutionFlowButton(attempt.interaction, harness.ctx);
    assert.equal(handled, true);
    assert.deepEqual(attempt.replies, ["管理者のみ操作できます。"]);
  }

  assert.equal(harness.kicks.length, 0);
  assert.equal(harness.row.status, "open");
  assert.equal((JSON.parse(harness.row.state) as { phase: string }).phase, "admin_pending");
});

test("execution flow rejects votes from bot users without saving them", async (t) => {
  const flowId = "flow-vote-bot";
  t.mock.method(Date, "now", () => FIXED_NOW_MS);
  t.after(() => {
    executionTimers.clearAll();
    releaseExecutionTarget(flowId);
  });

  const harness = createFlowHarness(flowId, createPoll1State());
  const botVote = harness.makeVoteInteraction("bot-1", "2", { bot: true });
  const handled = await handleExecutionFlowButton(botVote.interaction, harness.ctx);

  assert.equal(handled, true);
  assert.deepEqual(botVote.replies, ["BOT は投票できません。"]);
  assert.deepEqual((JSON.parse(harness.row.state) as { votes_poll1: Record<string, string> }).votes_poll1, {});
});

test("execution flow preserves multiple voters' choices in poll2", async (t) => {
  const flowId = "flow-poll2-multi-vote";
  t.mock.method(Date, "now", () => FIXED_NOW_MS);
  t.after(() => {
    executionTimers.clearAll();
    releaseExecutionTarget(flowId);
  });

  const harness = createFlowHarness(
    flowId,
    createPoll1State({
      phase: "poll2_pending",
      resolved_action: "timeout",
      poll2_message_id: "poll2-msg",
      poll2_deadline_ms: FIXED_NOW_MS + 60_000,
    }),
  );

  const vote1 = harness.makeVoteInteraction("voter-1", "2");
  const vote2 = harness.makeVoteInteraction("voter-2", "3");
  await handleExecutionFlowButton(vote1.interaction, harness.ctx);
  await handleExecutionFlowButton(vote2.interaction, harness.ctx);

  assert.deepEqual(vote1.replies, ["投票しました。"]);
  assert.deepEqual(vote2.replies, ["投票しました。"]);
  assert.deepEqual(
    (JSON.parse(harness.row.state) as { votes_poll2: Record<string, string> }).votes_poll2,
    { "voter-1": "2", "voter-2": "3" },
  );
});
