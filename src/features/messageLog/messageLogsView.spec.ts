import assert from "node:assert/strict";
import type { Pool } from "pg";
import { createPgPool, quotePgIdent } from "../../core/db/postgres.js";
import { ensurePostgresMessageLogsSchema } from "./messageLogsSchema.js";
import { prepareMessageAttachmentStorePostgres } from "./messageAttachmentArchive.js";
import type { SearchSession } from "./messageLogFilters.js";
import { buildExportTextPostgres, fetchLogsForExportPostgres, searchMessageLogsPostgres } from "./messageLogRepository.js";
import { getOptionalPostgresTestUrl } from "../../test/postgresTestEnv.js";

async function insertExportLog(
  pool: Pool,
  entry: {
    logType: string;
    guildId: string;
    messageId: string;
    content: string;
    time: string;
    createdAt?: string;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO message_logs
     (log_type, guild_id, channel_id, user_id, user_name, content, attachments, attachments_json, time, message_id, author_id, author_tag, author_display_name, created_at, embeds_json, reply_ref_json, attachment_count)
     VALUES ($1, $2, $3, $4, 'user#1', $5, '[]', '[]', $6, $7, $4, 'user#1', '表示名', $8, '[]', NULL, 0)`,
    [
      entry.logType,
      entry.guildId,
      "323456789012345678",
      "323456789012345678",
      entry.content,
      entry.time,
      entry.messageId,
      entry.createdAt ?? entry.time,
    ],
  );
}

async function insertStoredAttachment(
  pool: Pool,
  entry: { guildId: string; messageId: string; attachmentId: string; filename: string; sizeBytes: number },
): Promise<void> {
  await pool.query(
    `INSERT INTO message_log_attachment_files
     (guild_id, message_id, attachment_id, filename, content_type, size_bytes, kind, storage_relpath, sha256_hex, source_url, fetched_at)
     VALUES ($1, $2, $3, $4, 'text/plain', $5, 'file', $6, NULL, NULL, $7)`,
    [
      entry.guildId,
      entry.messageId,
      entry.attachmentId,
      entry.filename,
      entry.sizeBytes,
      `files/${entry.filename}`,
      "2026-07-11T00:00:00.000Z",
    ],
  );
}

function buildExportSession(guildId: string): SearchSession {
  return {
    id: "spec-export",
    ownerId: "999999999999999999",
    guildId,
    keyword: "",
    userId: null,
    channelId: null,
    fromIso: null,
    toIso: null,
    attachmentsOnly: false,
    page: 0,
    createdAt: Date.now(),
    lastTouchedAt: Date.now(),
  };
}

function findExportEntry(text: string, marker: string): string {
  const entry = text.split("\n\n----------------------------------------\n\n").find((part) => part.includes(marker));
  assert.ok(entry, `missing export entry: ${marker}`);
  return entry;
}

async function run(): Promise<void> {
  const connectionString = getOptionalPostgresTestUrl("TEST_DATABASE_URL", "messageLogsView.spec.ts");
  if (!connectionString) return;
  const logSchema = `message_log_view_spec_${process.pid}_${Date.now()}`;
  const attachmentSchema = `${logSchema}_attachments`;
  const pool = await createPgPool(connectionString, logSchema);
  const attachmentPool = await createPgPool(connectionString, attachmentSchema);
  try {
    await ensurePostgresMessageLogsSchema(pool);
    await prepareMessageAttachmentStorePostgres(attachmentPool);
    await pool.query(
      `INSERT INTO message_logs
       (log_type, guild_id, channel_id, user_id, user_name, content, attachments, attachments_json, time, message_id, author_id, author_tag, author_display_name, created_at, embeds_json, reply_ref_json, attachment_count)
       VALUES ('normal', $1, $2, $3, 'user#1', 'PostgreSQLのログ', '[]', '[]', $4, $5, $3, 'user#1', '表示名', $4, '[]', NULL, 0)`,
      ["123456789012345678", "223456789012345678", "323456789012345678", "2026-07-11T00:00:00.000Z", "423456789012345678"],
    );
    const session: SearchSession = {
      id: "spec",
      ownerId: "999999999999999999",
      guildId: "123456789012345678",
      keyword: "PostgreSQL",
      userId: null,
      channelId: null,
      fromIso: null,
      toIso: null,
      attachmentsOnly: false,
      page: 0,
      createdAt: Date.now(),
      lastTouchedAt: Date.now(),
    };
    const page = await searchMessageLogsPostgres(pool, session, "999999999999999999");
    assert.equal(page.total, 1);
    assert.equal(page.rows[0]?.message_id, "423456789012345678");
    const exported = await fetchLogsForExportPostgres(pool, session, "999999999999999999", 50);
    const content = await buildExportTextPostgres(attachmentPool, session, exported.rows, exported.total);
    assert.equal(exported.total, 1);
    assert.match(content, /PostgreSQLのログ/);
    assert.match(content, /423456789012345678/);

    const guildA = "123456789012345678";
    const guildB = "223456789012345678";
    const messageOne = "423456789012345102";
    const messageFour = "423456789012345104";
    await insertExportLog(pool, {
      logType: "normal",
      guildId: guildA,
      messageId: "423456789012345101",
      content: "export-a-none",
      time: "2026-07-11T00:00:01.000Z",
    });
    await insertExportLog(pool, {
      logType: "normal",
      guildId: guildA,
      messageId: messageOne,
      content: "export-a-one",
      time: "2026-07-11T00:00:02.000Z",
    });
    await insertExportLog(pool, {
      logType: "normal",
      guildId: guildA,
      messageId: "423456789012345103",
      content: "export-a-multi",
      time: "2026-07-11T00:00:03.000Z",
    });
    await insertExportLog(pool, {
      logType: "edit",
      guildId: guildA,
      messageId: messageFour,
      content: "export-a-edit",
      time: "2026-07-11T00:00:04.000Z",
    });
    await insertExportLog(pool, {
      logType: "delete",
      guildId: guildA,
      messageId: messageFour,
      content: "export-a-delete",
      time: "2026-07-11T00:00:05.000Z",
    });
    await insertExportLog(pool, {
      logType: "normal",
      guildId: guildB,
      messageId: messageOne,
      content: "export-b-same",
      time: "2026-07-11T00:00:06.000Z",
    });
    await insertStoredAttachment(attachmentPool, {
      guildId: guildA,
      messageId: messageOne,
      attachmentId: "att-a2",
      filename: "a2.txt",
      sizeBytes: 100,
    });
    await insertStoredAttachment(attachmentPool, {
      guildId: guildA,
      messageId: "423456789012345103",
      attachmentId: "att-z",
      filename: "z.txt",
      sizeBytes: 200,
    });
    await insertStoredAttachment(attachmentPool, {
      guildId: guildA,
      messageId: "423456789012345103",
      attachmentId: "att-a",
      filename: "a.txt",
      sizeBytes: 300,
    });
    await insertStoredAttachment(attachmentPool, {
      guildId: guildA,
      messageId: messageFour,
      attachmentId: "att-shared",
      filename: "shared.txt",
      sizeBytes: 400,
    });
    await insertStoredAttachment(attachmentPool, {
      guildId: guildB,
      messageId: messageOne,
      attachmentId: "att-b",
      filename: "b.txt",
      sizeBytes: 500,
    });

    const sessionA = buildExportSession(guildA);
    const sessionB = buildExportSession(guildB);
    const fetchedA = await fetchLogsForExportPostgres(
      pool,
      sessionA,
      "999999999999999999",
      50,
    );
    const fetchedB = await fetchLogsForExportPostgres(
      pool,
      sessionB,
      "999999999999999999",
      50,
    );
    const combinedRows = [...fetchedA.rows, ...fetchedB.rows];

    // 添付照合クエリの回数を数える
    let attachmentQueryCount = 0;
    const countedAttachmentPool = new Proxy(attachmentPool, {
      get(target, property, receiver) {
        if (property === "query") {
          return (text: string, values?: unknown[]) => {
            attachmentQueryCount += 1;
            return target.query(text, values);
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });

    const exportText = await buildExportTextPostgres(
      countedAttachmentPool,
      sessionA,
      combinedRows,
      combinedRows.length,
    );

    // 複数メッセージの添付が混ざらず、1メッセージの複数添付はattachment_id順に並ぶ
    assert.equal(attachmentQueryCount, 1);
    const entryNone = findExportEntry(exportText, "export-a-none");
    assert.doesNotMatch(entryNone, /保存済み添付:/);
    const entryOne = findExportEntry(exportText, "export-a-one");
    assert.match(entryOne, /保存済み添付:\n {2}- a2\.txt: files\/a2\.txt \(100 B\)/);
    assert.doesNotMatch(entryOne, /b\.txt|a\.txt|z\.txt|shared\.txt/);
    const entryMulti = findExportEntry(exportText, "export-a-multi");
    assert.match(
      entryMulti,
      /保存済み添付:\n {2}- a\.txt: files\/a\.txt \(300 B\)\n {2}- z\.txt: files\/z\.txt \(200 B\)/,
    );
    assert.doesNotMatch(entryMulti, /a2\.txt|b\.txt|shared\.txt/);

    // 同じメッセージの編集ログと削除ログの両方に添付が付く
    const entryEdit = findExportEntry(exportText, "export-a-edit");
    const entryDelete = findExportEntry(exportText, "export-a-delete");
    assert.match(entryEdit, /保存済み添付:\n {2}- shared\.txt: files\/shared\.txt \(400 B\)/);
    assert.match(entryDelete, /保存済み添付:\n {2}- shared\.txt: files\/shared\.txt \(400 B\)/);

    // 別サーバーで同じmessage_idの添付が混ざらない
    const entryB = findExportEntry(exportText, "export-b-same");
    assert.match(entryB, /保存済み添付:\n {2}- b\.txt: files\/b\.txt \(500 B\)/);
    assert.doesNotMatch(entryB, /a2\.txt|a\.txt|z\.txt|shared\.txt/);

    // 旧データの空の created_at は time を日時として扱い、オフセット付きの日時も実際の時刻で
    // 絞り込み・並び替えする（文字列のまま比べると空文字やオフセットの違いで結果がずれる）
    await insertExportLog(pool, {
      logType: "normal",
      guildId: guildA,
      messageId: "423456789012345201",
      content: "legacy-empty-created",
      time: "2026-07-11T00:00:07.000Z",
      createdAt: "",
    });
    await insertExportLog(pool, {
      logType: "normal",
      guildId: guildA,
      messageId: "423456789012345202",
      content: "legacy-offset",
      time: "2026-07-11T08:30:00.000+09:00",
      createdAt: "2026-07-11T08:30:00.000+09:00",
    });
    await insertExportLog(pool, {
      logType: "normal",
      guildId: guildA,
      messageId: "423456789012345203",
      content: "legacy-order-offset",
      time: "2026-07-11T08:30:00.000+09:00",
      createdAt: "2026-07-11T08:30:00.000+09:00",
    });
    await insertExportLog(pool, {
      logType: "normal",
      guildId: guildA,
      messageId: "423456789012345204",
      content: "legacy-order-z",
      time: "2026-07-11T00:00:00.000Z",
    });

    const emptyCreatedPage = await searchMessageLogsPostgres(
      pool,
      {
        ...buildExportSession(guildA),
        keyword: "legacy-empty-created",
        fromIso: "2026-07-11T00:00:06.000Z",
        toIso: "2026-07-11T00:00:08.000Z",
      },
      "999999999999999999",
    );
    assert.equal(emptyCreatedPage.total, 1);
    assert.equal(emptyCreatedPage.rows[0]?.content, "legacy-empty-created");

    const offsetSession: SearchSession = {
      ...buildExportSession(guildA),
      keyword: "legacy-offset",
      fromIso: "2026-07-10T23:00:00.000Z",
      toIso: "2026-07-10T23:59:59.000Z",
    };
    const offsetPage = await searchMessageLogsPostgres(pool, offsetSession, "999999999999999999");
    assert.equal(offsetPage.total, 1);
    assert.equal(offsetPage.rows[0]?.content, "legacy-offset");
    const offsetExport = await fetchLogsForExportPostgres(
      pool,
      offsetSession,
      "999999999999999999",
      50,
    );
    assert.equal(offsetExport.total, 1);
    assert.equal(offsetExport.rows[0]?.content, "legacy-offset");

    const orderPage = await searchMessageLogsPostgres(
      pool,
      { ...buildExportSession(guildA), keyword: "legacy-order-" },
      "999999999999999999",
    );
    assert.deepEqual(
      orderPage.rows.map((row) => row.content),
      ["legacy-order-z", "legacy-order-offset"],
    );

    // 行数が少なくても照合は1クエリで、対象がなければクエリを出さない
    const singleRow = fetchedA.rows.find((row) => row.content === "export-a-one");
    assert.ok(singleRow);
    attachmentQueryCount = 0;
    await buildExportTextPostgres(countedAttachmentPool, sessionA, [singleRow], 1);
    assert.equal(attachmentQueryCount, 1);
    attachmentQueryCount = 0;
    const emptyExport = await buildExportTextPostgres(countedAttachmentPool, sessionA, [], 0);
    assert.equal(attachmentQueryCount, 0);
    assert.doesNotMatch(emptyExport, /保存済み添付:/);

    // poolが未指定なら照合せず添付を出力しない
    const noPoolExport = await buildExportTextPostgres(
      undefined,
      sessionA,
      fetchedA.rows,
      fetchedA.total,
    );
    assert.doesNotMatch(noPoolExport, /保存済み添付:/);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(logSchema)} CASCADE`);
    await attachmentPool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(attachmentSchema)} CASCADE`);
    await pool.end();
    await attachmentPool.end();
  }
}

void run()
  .then(() => console.log("messageLogsView.spec.ts: all available assertions passed"))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
