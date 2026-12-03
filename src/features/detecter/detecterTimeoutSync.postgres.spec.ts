import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { Pool } from "pg";
import { createPostgresMainKysely } from "../../core/db/kysely.js";
import { getOptionalPostgresTestUrl } from "../../test/postgresTestEnv.js";
import { createPendingAppealStartContext } from "../appeals/appealPending.js";
import { DetecterService } from "./detecterService.js";
import {
  ensurePostgresDetecterTimeoutRecordSchema,
  findActiveTimeoutRecord,
  getTimeoutRecord,
  insertTimeoutRecord,
  migratePostgresDetecterTimeoutBannedStatus,
  migratePostgresDetecterTimeoutNeedsRefresh,
  updateTimeoutRecord,
} from "./detecterTimeoutRecordRepo.js";
import { DetecterTimeoutSync, resolveTimeoutChange } from "./detecterTimeoutSync.js";

const now = new Date("2026-12-02T00:00:00.000Z");
const past = new Date("2026-12-01T23:00:00.000Z");
const future = new Date("2026-12-02T01:00:00.000Z");
const later = new Date("2026-12-02T02:00:00.000Z");

test("a timeout that still has the recorded end is unchanged", () => {
  assert.equal(resolveTimeoutChange({ timeout_end: future }, new Date(future), now), null);
});

test("extension and shortening keep the record active with the actual end", () => {
  assert.equal(resolveTimeoutChange({ timeout_end: future }, later, now)?.timeout_end, later);
  assert.equal(resolveTimeoutChange({ timeout_end: later }, future, now)?.status, "active");
});

test("an end that disappears early is a release, and a passed end is an expiry", () => {
  assert.deepEqual(
    resolveTimeoutChange({ timeout_end: future }, null, now),
    { status: "released", timeout_end: future, ended_at: now },
  );
  assert.deepEqual(
    resolveTimeoutChange({ timeout_end: past }, null, now),
    { status: "expired", timeout_end: past, ended_at: past },
  );
  // 停止中に期限が短縮され、そのまま終わった場合は、実際の終了日時を使う。
  assert.equal(resolveTimeoutChange({ timeout_end: future }, past, now)?.ended_at, past);
  // 期限後に付いたタイムアウトを、古い記録の延長として扱わない。
  assert.deepEqual(
    resolveTimeoutChange({ timeout_end: past }, future, now),
    { status: "expired", timeout_end: past, ended_at: past },
  );
});

const connectionString = getOptionalPostgresTestUrl(
  "TEST_DATABASE_URL",
  "detecterTimeoutSync.postgres.spec.ts",
);

if (connectionString) {
  const schema = `detecter_timeout_${process.pid}_${Date.now()}`;
  const adminPool = new Pool({ connectionString });
  const schemaPool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  const db = createPostgresMainKysely({ connectionString, schema });
  const guildId = "100000000000000001";
  const targetId = "200000000000000002";
  const actorId = "300000000000000003";

  let actualEnd: Date | null = null;
  let fetchError: Error | null = null;
  let editError: Error | null = null;
  let isBanned = false;
  let auditCount = 1n;
  let sends: string[] = [];
  let edits: Record<string, string> = {};

  const recordEdit = async (id: string, payload: unknown) => {
    if (editError) {
      throw editError;
    }
    edits[id] = JSON.stringify(payload);
  };
  const recordSend = (id: string) => async (payload: unknown) => {
    sends.push(JSON.stringify(payload));
    return { id };
  };
  const logChannel = {
    id: "log-channel",
    isTextBased: () => true,
    messages: { edit: recordEdit },
    send: recordSend("log"),
  };
  const guild = {
    id: guildId,
    name: "テストサーバー",
    ownerId: actorId,
    channels: { cache: new Map([["400000000000000004", logChannel]]) },
    members: {
      me: { permissions: { has: () => true } },
      fetch: async (options: { cache?: boolean }) => {
        // 控えを書き換えると、後の変更通知が消える。
        assert.equal(options.cache, false);
        if (fetchError) {
          throw fetchError;
        }
        return { communicationDisabledUntil: actualEnd };
      },
    },
    bans: {
      fetch: async () => {
        if (!isBanned) {
          throw Object.assign(new Error("Unknown Ban"), { code: 10_026 });
        }
      },
    },
    fetchAuditLogs: async () => ({
      entries: new Map([["1", {
        id: String(500000000000000000n + auditCount++),
        target: { id: targetId },
        executor: { id: actorId, username: "mod" },
        reason: "荒らし",
        createdAt: new Date(),
        changes: [{ key: "communication_disabled_until", new: actualEnd?.toISOString() }],
      }]]),
    }),
  };
  const user = {
    id: targetId,
    bot: false,
    username: "user",
    createDM: async () => ({ messages: { edit: recordEdit } }),
    send: recordSend("dm"),
  };
  const ctx = {
    db,
    config: {
      GUILD_ID: guildId,
      MOD_LOG_CHANNEL_ID: "400000000000000004",
      DETECTER_PROMPT_TIMEOUT_SEC: 60,
      DETECTER_AUDIT_WINDOW_SEC: 45,
      DETECTER_DEFAULT_APPEAL_WINDOW_SEC: 60,
      DETECTER_DEFAULT_REASON_TEXT: "理由なし",
    },
    log: { warn: () => undefined, error: console.error, debug: () => undefined },
    client: {
      guilds: { cache: new Map([[guildId, guild]]) },
      channels: { cache: new Map(), fetch: async () => logChannel },
      users: { cache: new Map(), fetch: async () => user },
    },
  } as never;

  async function insertActive(timeoutEnd: Date): Promise<void> {
    await insertTimeoutRecord(ctx, {
      eventId: "event", guildId, targetId, actorId, reason: "荒らし", timeoutEnd,
    });
    const appealContextId = createPendingAppealStartContext({
      guildId, userId: targetId, timeoutStart: 0, timeoutEnd: 0,
      punishmentType: "timeout", punishmentReason: "荒らし", detecterIncidentId: null,
    });
    await updateTimeoutRecord(ctx, "event", {
      log_channel_id: "log-channel",
      log_message_id: "log",
      dm_message_id: "dm",
      appeal_context_id: appealContextId,
    });
  }

  async function runStartupSync(): Promise<void> {
    const sync = new DetecterTimeoutSync(ctx, () => false);
    await sync.start();
    sync.stop();
  }

  function memberWith(end: Date | null) {
    return { id: targetId, guild, user, communicationDisabledUntil: end } as never;
  }

  before(async () => {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    await ensurePostgresDetecterTimeoutRecordSchema(schemaPool);
    await migratePostgresDetecterTimeoutNeedsRefresh(schemaPool);
    await migratePostgresDetecterTimeoutBannedStatus(schemaPool);
    await schemaPool.query(`
      CREATE TABLE guild_settings (
        guild_id text PRIMARY KEY, data jsonb NOT NULL, revision integer NOT NULL DEFAULT 0,
        updated_at timestamptz DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE detecter_incidents (
        id text, guild_id text, audit_entry_id text, executor_id text, target_id text,
        action_type text, reason text, appeal_ticket_id text, created_at timestamptz
      );
    `);
  });

  beforeEach(async () => {
    await schemaPool.query("TRUNCATE detecter_timeout_records");
    actualEnd = null;
    fetchError = null;
    editError = null;
    isBanned = false;
    sends = [];
    edits = {};
  });

  after(async () => {
    await db.destroy();
    await schemaPool.end();
    await adminPool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await adminPool.end();
  });

  test("startup sync marks a natural expiry and removes the appeal button", async () => {
    const end = new Date(Date.now() - 60_000);
    await insertActive(end);
    await runStartupSync();

    const record = await getTimeoutRecord(ctx, "event");
    assert.equal(record?.status, "expired");
    assert.equal(record?.ended_at?.getTime(), end.getTime());
    assert.match(edits.log ?? "", /タイムアウト終了/);
    assert.match(edits.dm ?? "", /タイムアウト終了/);
    assert.doesNotMatch(edits.dm ?? "", /異議/);
  });

  test("startup sync picks up an extension made while the bot was stopped", async () => {
    await insertActive(new Date(Date.now() + 60_000));
    actualEnd = new Date(Date.now() + 120_000);
    await runStartupSync();

    const record = await getTimeoutRecord(ctx, "event");
    assert.equal(record?.status, "active");
    assert.equal(record?.timeout_end.getTime(), actualEnd.getTime());
    assert.match(edits.dm ?? "", /異議申し立て/);
  });

  test("a temporary API failure leaves the record active, and a departed member expires", async () => {
    await insertActive(new Date(Date.now() - 60_000));
    fetchError = new Error("503");
    await runStartupSync();
    assert.equal((await getTimeoutRecord(ctx, "event"))?.status, "active");

    fetchError = Object.assign(new Error("Unknown Member"), { code: 10_007 });
    await runStartupSync();
    assert.equal((await getTimeoutRecord(ctx, "event"))?.status, "expired");
  });

  test("timeout, immediate release, and re-timeout through member updates", async () => {
    const service = new DetecterService(ctx);
    const firstEnd = new Date(Date.now() + 600_000);
    actualEnd = firstEnd;
    const applied = service.onGuildMemberUpdate(memberWith(null), memberWith(firstEnd));

    // 監査ログの確認が終わる前に解除された場合も、記録の保存後に解除が反映される。
    const released = service.onGuildMemberUpdate(memberWith(firstEnd), memberWith(null));
    await applied;
    actualEnd = null;
    await released;
    assert.equal(sends.length, 2, "ログとDMを1件ずつ送る");
    assert.match(edits.log ?? "", /タイムアウト解除済み/);
    assert.equal(await findActiveTimeoutRecord(ctx, guildId, targetId), undefined);

    // 再びタイムアウトされたときは、新しい記録を作る。
    const secondEnd = new Date(Date.now() + 1_200_000);
    actualEnd = secondEnd;
    await service.onGuildMemberUpdate(memberWith(null), memberWith(secondEnd));
    assert.equal(sends.length, 4);

    // 延長は、今ある記録だけを書き換える。
    const extendedEnd = new Date(Date.now() + 1_800_000);
    actualEnd = extendedEnd;
    await service.onGuildMemberUpdate(memberWith(secondEnd), memberWith(extendedEnd));
    assert.equal(sends.length, 4);
    const active = await findActiveTimeoutRecord(ctx, guildId, targetId);
    assert.equal(active?.timeout_end.getTime(), extendedEnd.getTime());
    service.dispose();
  });

  test("the reason button stays until the reason is submitted", async () => {
    const originalFetch = guild.fetchAuditLogs;
    guild.fetchAuditLogs = async () => {
      const audits = await originalFetch();
      for (const entry of audits.entries.values()) {
        entry.reason = "";
        entry.id = "600000000000000006";
      }
      return audits;
    };
    const service = new DetecterService(ctx);
    try {
      const end = new Date(Date.now() + 2_400_000);
      actualEnd = end;
      await service.onGuildMemberUpdate(memberWith(null), memberWith(end));
      assert.equal(sends.length, 1, "理由の入力前は DM を送らない");

      actualEnd = null;
      await service.onGuildMemberUpdate(memberWith(end), memberWith(null));
      assert.match(edits.log ?? "", /detecter:reasonPrompt:/);

      const rows = await schemaPool.query("SELECT event_id FROM detecter_timeout_records");
      await service.submitModeratorReason(actorId, rows.rows[0].event_id, "連投");
      assert.match(edits.log ?? "", /連投/);
      assert.doesNotMatch(edits.log ?? "", /detecter:reasonPrompt:/);
      assert.match(sends[1] ?? "", /タイムアウト解除済み/);
    } finally {
      guild.fetchAuditLogs = originalFetch;
      service.dispose();
    }
  });

  test("a release followed by a quick re-timeout makes a new record", async () => {
    const service = new DetecterService(ctx);
    const firstEnd = new Date(Date.now() + 600_000);
    const secondEnd = new Date(Date.now() + 900_000);
    await insertActive(firstEnd);

    // 解除の通知を処理する時点で、Discord はすでに付け直した後の状態を返す。
    actualEnd = secondEnd;
    await service.onGuildMemberUpdate(memberWith(firstEnd), memberWith(null));
    await service.onGuildMemberUpdate(memberWith(null), memberWith(secondEnd));
    service.dispose();
    assert.equal((await getTimeoutRecord(ctx, "event"))?.status, "released");
    const active = await findActiveTimeoutRecord(ctx, guildId, targetId);
    assert.notEqual(active?.event_id, "event");
    assert.equal(active?.timeout_end.getTime(), secondEnd.getTime());
    assert.equal(sends.length, 2);
  });

  test("two extensions followed by a release do not make a new record", async () => {
    const service = new DetecterService(ctx);
    const ends = [600_000, 900_000, 1_200_000].map((ms) => new Date(Date.now() + ms));
    await insertActive(ends[0]!);
    actualEnd = null;
    await Promise.all([
      service.onGuildMemberUpdate(memberWith(ends[0]!), memberWith(ends[1]!)),
      service.onGuildMemberUpdate(memberWith(ends[1]!), memberWith(ends[2]!)),
      service.onGuildMemberUpdate(memberWith(ends[2]!), memberWith(null)),
    ]);
    service.dispose();
    assert.equal(sends.length, 0);
    assert.equal((await getTimeoutRecord(ctx, "event"))?.status, "released");
  });

  test("an extension observed before the end stays an extension after waiting", async () => {
    const sync = new DetecterTimeoutSync(ctx, () => false);
    const end = new Date(Date.now() - 1_000);
    const extendedEnd = new Date(Date.now() + 600_000);
    await insertActive(end);
    actualEnd = extendedEnd;
    const isHandled = await sync.handleMemberUpdate(guild as never, targetId, {
      beforeEnd: end, afterEnd: extendedEnd, observedAt: new Date(end.getTime() - 1_000),
    });
    assert.equal(isHandled, true);
    const record = await getTimeoutRecord(ctx, "event");
    assert.equal(record?.status, "active");
    assert.equal(record?.timeout_end.getTime(), extendedEnd.getTime());
  });

  test("unrelated member updates do not read the audit log", async () => {
    const service = new DetecterService(ctx);
    const countBefore = auditCount;
    await service.onGuildMemberUpdate(memberWith(null), memberWith(null));
    service.dispose();
    assert.equal(auditCount, countBefore);
  });

  test("a short write failure does not lose the record", async () => {
    await schemaPool.query("ALTER TABLE detecter_timeout_records RENAME TO unavailable_records");
    const inserting = insertActive(new Date(Date.now() + 60_000));
    // 先に完了しても未処理の失敗にならないよう、結果を受け取る準備をしてから表を戻す。
    const settled = Promise.allSettled([inserting]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await schemaPool.query("ALTER TABLE unavailable_records RENAME TO detecter_timeout_records");
    await settled;
    assert.equal((await getTimeoutRecord(ctx, "event"))?.dm_message_id, "dm");
  });

  test("an update that keeps failing warns once and stops after a day", async (t) => {
    await insertActive(new Date(Date.now() - 60_000));
    editError = Object.assign(new Error("Missing Permissions"), { code: 50_013 });
    let warnings = 0;
    const countingCtx = { ...(ctx as object), log: { warn: () => { warnings += 1; } } } as never;
    const sync = new DetecterTimeoutSync(countingCtx, () => false);
    await sync.start();
    await sync.start();
    assert.equal(warnings, 1);
    assert.equal((await getTimeoutRecord(ctx, "event"))?.needs_refresh, true);

    const realNow = Date.now();
    t.mock.method(Date, "now", () => realNow + 25 * 60 * 60 * 1000);
    await sync.start();
    sync.stop();
    assert.equal((await getTimeoutRecord(ctx, "event"))?.needs_refresh, false);
  });

  test("a ban closes the active record and is still logged", async () => {
    const service = new DetecterService(ctx);
    await insertActive(new Date(Date.now() + 600_000));
    await service.onGuildBanAdd({ guild, user } as never);
    service.dispose();
    assert.equal((await getTimeoutRecord(ctx, "event"))?.status, "banned");
    assert.match(edits.log ?? "", /BANにより終了/);
    assert.match(edits.dm ?? "", /BANにより終了/);
    assert.doesNotMatch(edits.dm ?? "", /異議/);
    assert.match(sends[0] ?? "", /🔨 BAN/);
  });

  test("a ban made while the bot was stopped is found, but leaving is not a ban", async () => {
    await insertActive(new Date(Date.now() + 600_000));
    fetchError = Object.assign(new Error("Unknown Member"), { code: 10_007 });
    await runStartupSync();
    assert.equal((await getTimeoutRecord(ctx, "event"))?.status, "active");

    isBanned = true;
    await runStartupSync();
    assert.equal((await getTimeoutRecord(ctx, "event"))?.status, "banned");
  });

  test("a failed message update is retried until it succeeds", async () => {
    await insertActive(new Date(Date.now() - 60_000));
    editError = new Error("503");
    await runStartupSync();
    assert.equal((await getTimeoutRecord(ctx, "event"))?.status, "expired");
    assert.equal((await getTimeoutRecord(ctx, "event"))?.needs_refresh, true);

    editError = null;
    await runStartupSync();
    assert.match(edits.log ?? "", /タイムアウト終了/);
    assert.match(edits.dm ?? "", /タイムアウト終了/);
    assert.equal((await getTimeoutRecord(ctx, "event"))?.needs_refresh, false);
  });

  test("a deleted message is not retried", async () => {
    await insertActive(new Date(Date.now() - 60_000));
    editError = Object.assign(new Error("Unknown Message"), { code: 10_008 });
    await runStartupSync();
    assert.equal((await getTimeoutRecord(ctx, "event"))?.needs_refresh, false);
  });

  test("the periodic check finds a release whose notification was missed", async (t) => {
    await insertActive(new Date(Date.now() + 3_600_000));
    const end = new Date(Date.now() + 3_600_000);
    await updateTimeoutRecord(ctx, "event", { timeout_end: end });
    actualEnd = end;
    const setIntervalMock = t.mock.method(globalThis, "setInterval");
    const sync = new DetecterTimeoutSync(ctx, () => false);
    await sync.start();

    // 通知が届かないまま解除された後、5分ごとの確認が動く。
    actualEnd = null;
    const fullCheckIntervalMs = 5 * 60 * 1000;
    const fullCheck = setIntervalMock.mock.calls
      .find((call) => call.arguments[1] === fullCheckIntervalMs);
    assert.ok(fullCheck, "5分ごとの確認が登録される");
    fullCheck.arguments[0]();
    sync.stop();
    const deadline = Date.now() + 5_000;
    while ((await getTimeoutRecord(ctx, "event"))?.needs_refresh !== false
      || !edits.dm) {
      assert.ok(Date.now() < deadline, "解除が反映される");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal((await getTimeoutRecord(ctx, "event"))?.status, "released");
    assert.match(edits.log ?? "", /タイムアウト解除済み/);
  });

  test("a new timeout is still logged when the records cannot be read", async () => {
    const service = new DetecterService(ctx);
    await schemaPool.query("ALTER TABLE detecter_timeout_records RENAME TO unavailable_records");
    try {
      const end = new Date(Date.now() + 3_000_000);
      actualEnd = end;
      await service.onGuildMemberUpdate(memberWith(null), memberWith(end));
      assert.match(sends[0] ?? "", /タイムアウト中/);
      assert.equal(sends.length, 2);
    } finally {
      await schemaPool.query("ALTER TABLE unavailable_records RENAME TO detecter_timeout_records");
      service.dispose();
    }
  });
}
