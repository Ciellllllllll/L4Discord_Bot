import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import type { Message, PartialMessage } from "discord.js";
import type { Pool } from "pg";
import type pino from "pino";
import { archiveMessageAttachmentsFromDiscordPostgres } from "./messageAttachmentArchive.js";

const MIB = 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 25 * MIB;

type LogEntry = {
  level: "debug" | "warn";
  fields: Record<string, unknown>;
  message: string;
};

function createLogger(entries: LogEntry[]): pino.Logger {
  const record = (level: "debug" | "warn") => (
    fields: Record<string, unknown>,
    message: string,
  ) => {
    entries.push({ level, fields, message });
  };
  return { debug: record("debug"), warn: record("warn") } as unknown as pino.Logger;
}

function createPool(alreadyStored: boolean): { pool: Pool; insertedRows: unknown[][] } {
  const insertedRows: unknown[][] = [];
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("INSERT INTO message_log_attachment_files")) {
        insertedRows.push(params ?? []);
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: alreadyStored ? 1 : 0, rows: alreadyStored ? [{ ok: 1 }] : [] };
    },
  } as unknown as Pool;
  return { pool, insertedRows };
}

function createMessage(
  url: string,
  attachment: { id?: string; name?: string; size?: number; contentType?: string | null } = {},
): Message | PartialMessage {
  const contentType = attachment.contentType === undefined ? "video/mp4" : attachment.contentType;
  return {
    guildId: "111",
    id: "222",
    attachments: new Map([
      ["0", {
        id: attachment.id ?? "333",
        url,
        name: attachment.name ?? "a.mp4",
        size: attachment.size ?? 100,
        contentType,
      }],
    ]),
  } as unknown as Message;
}

function guildDir(root: string): string {
  return join(root, "111");
}

function attachmentPath(root: string): string {
  return join(root, "111", "222_333.mp4");
}

async function listDirIfExists(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function withTempRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "message-attachment-archive-"));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function withFetch(fetchImpl: typeof fetch, fn: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function repeatedChunkStream(
  chunk: Uint8Array,
  count: number,
  onCancel: () => void,
  closeAtEnd: boolean,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < count; i += 1) {
        controller.enqueue(chunk);
      }
      if (closeAtEnd) {
        controller.close();
      }
    },
    cancel() {
      onCancel();
    },
  });
}

test("応答本文をファイルへ流して保存し、DBとファイルの値をそろえる", async () => {
  await withTempRoot(async (root) => {
    const payload = Buffer.from("streamed-attachment-content-".repeat(100));
    const pieces = [payload.subarray(0, 100), payload.subarray(100, 500), payload.subarray(500)];
    const logs: LogEntry[] = [];
    const { pool, insertedRows } = createPool(false);
    const url = "http://example.test/attachment";

    // 分割された本文を順に流す応答を返す。
    await withFetch(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const piece of pieces) {
            controller.enqueue(piece);
          }
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }, async () => {
      await archiveMessageAttachmentsFromDiscordPostgres(
        pool,
        root,
        createMessage(url),
        createLogger(logs),
      );
    });

    // ファイル・DB・ログが従来と同じ値になることを確かめる。
    const saved = await readFile(attachmentPath(root));
    assert.deepEqual(saved, payload);
    assert.deepEqual(await listDirIfExists(guildDir(root)), ["222_333.mp4"]);
    assert.deepEqual(logs, []);
    assert.equal(insertedRows.length, 1);
    const row = insertedRows[0];
    const expectedRelpath = relative(process.cwd(), attachmentPath(root)).replace(/\\/g, "/");
    assert.equal(row[0], "111");
    assert.equal(row[1], "222");
    assert.equal(row[2], "333");
    assert.equal(row[3], "a.mp4");
    assert.equal(row[4], "video/mp4");
    assert.equal(row[5], payload.length);
    assert.equal(row[6], "video");
    assert.equal(row[7], expectedRelpath);
    assert.equal(row[8], sha256Hex(payload));
    assert.equal(row[9], url);
    assert.ok(Number.isFinite(Date.parse(String(row[10]))));
  });
});

test("保存済みの添付は取得も書き込みもしない", async () => {
  await withTempRoot(async (root) => {
    const logs: LogEntry[] = [];
    const { pool, insertedRows } = createPool(true);
    let fetchCalls = 0;

    // すでに DB にあるので fetch されないことを確かめる。
    await withFetch(async () => {
      fetchCalls += 1;
      return new Response("must not fetch", { status: 200 });
    }, async () => {
      await archiveMessageAttachmentsFromDiscordPostgres(
        pool,
        root,
        createMessage("http://example.test/attachment"),
        createLogger(logs),
      );
    });

    assert.equal(fetchCalls, 0);
    assert.equal(insertedRows.length, 0);
    assert.deepEqual(logs, []);
    assert.deepEqual(await listDirIfExists(root), []);
  });
});

test("content-length が上限を超える応答は本文を取り消してスキップする", async () => {
  await withTempRoot(async (root) => {
    const logs: LogEntry[] = [];
    const { pool, insertedRows } = createPool(false);
    const contentLength = String(MAX_DOWNLOAD_BYTES + 1);
    let canceled = false;

    // 上限を超える content-length の応答本文は読まずに破棄する。
    await withFetch(async () => {
      const stream = repeatedChunkStream(new Uint8Array(MIB), 30, () => {
        canceled = true;
      }, false);
      return new Response(stream, { status: 200, headers: { "content-length": contentLength } });
    }, async () => {
      await archiveMessageAttachmentsFromDiscordPostgres(
        pool,
        root,
        createMessage("http://example.test/attachment"),
        createLogger(logs),
      );
    });

    assert.equal(canceled, true);
    assert.equal(insertedRows.length, 0);
    assert.deepEqual(await listDirIfExists(guildDir(root)), []);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, "debug");
    assert.equal(logs[0].message, "attachment archive skipped (too large header)");
    assert.equal(logs[0].fields.cl, contentLength);
  });
});

test("content-length が無い応答でも上限を超えたら本文を取り消して失敗する", async () => {
  await withTempRoot(async (root) => {
    const logs: LogEntry[] = [];
    const { pool, insertedRows } = createPool(false);
    let canceled = false;

    // content-length なしで上限を超える本文を流す。
    await withFetch(async () => {
      const stream = repeatedChunkStream(new Uint8Array(MIB), MAX_DOWNLOAD_BYTES / MIB + 1, () => {
        canceled = true;
      }, false);
      return new Response(stream, { status: 200 });
    }, async () => {
      await archiveMessageAttachmentsFromDiscordPostgres(
        pool,
        root,
        createMessage("http://example.test/attachment"),
        createLogger(logs),
      );
    });

    assert.equal(canceled, true);
    assert.equal(insertedRows.length, 0);
    assert.deepEqual(await listDirIfExists(guildDir(root)), []);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, "warn");
    assert.equal(logs[0].message, "attachment archive error");
    assert.ok(logs[0].fields.err instanceof Error);
    assert.match(logs[0].fields.err.message, /^HTTP response too large/);
  });
});

test("content-length が実際より小さくても上限を超えたら失敗する", async () => {
  await withTempRoot(async (root) => {
    const logs: LogEntry[] = [];
    const { pool, insertedRows } = createPool(false);
    let canceled = false;

    // 小さい content-length を名乗る応答に上限超えの本文を流す。
    await withFetch(async () => {
      const stream = repeatedChunkStream(new Uint8Array(MIB), MAX_DOWNLOAD_BYTES / MIB + 1, () => {
        canceled = true;
      }, false);
      return new Response(stream, { status: 200, headers: { "content-length": "1000" } });
    }, async () => {
      await archiveMessageAttachmentsFromDiscordPostgres(
        pool,
        root,
        createMessage("http://example.test/attachment"),
        createLogger(logs),
      );
    });

    assert.equal(canceled, true);
    assert.equal(insertedRows.length, 0);
    assert.deepEqual(await listDirIfExists(guildDir(root)), []);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, "warn");
    assert.equal(logs[0].message, "attachment archive error");
    assert.ok(logs[0].fields.err instanceof Error);
    assert.match(logs[0].fields.err.message, /^HTTP response too large/);
  });
});

test("上限ちょうどの応答は保存する", async () => {
  await withTempRoot(async (root) => {
    const chunk = Buffer.alloc(MIB, 7);
    const chunkCount = MAX_DOWNLOAD_BYTES / MIB;
    const logs: LogEntry[] = [];
    const { pool, insertedRows } = createPool(false);
    let canceled = false;

    // 上限ちょうどの本文を流し切る。
    await withFetch(async () => {
      const stream = repeatedChunkStream(chunk, chunkCount, () => {
        canceled = true;
      }, true);
      return new Response(stream, { status: 200 });
    }, async () => {
      await archiveMessageAttachmentsFromDiscordPostgres(
        pool,
        root,
        createMessage("http://example.test/attachment"),
        createLogger(logs),
      );
    });

    const expectedHash = createHash("sha256");
    for (let i = 0; i < chunkCount; i += 1) {
      expectedHash.update(chunk);
    }
    const savedStat = await stat(attachmentPath(root));
    assert.equal(savedStat.size, MAX_DOWNLOAD_BYTES);
    assert.equal(canceled, false);
    assert.deepEqual(logs, []);
    assert.equal(insertedRows.length, 1);
    assert.equal(insertedRows[0][5], MAX_DOWNLOAD_BYTES);
    assert.equal(insertedRows[0][8], expectedHash.digest("hex"));
    assert.deepEqual(await listDirIfExists(guildDir(root)), ["222_333.mp4"]);
  });
});

test("HTTP エラーでは本文を取り消して warn ログを残す", async () => {
  await withTempRoot(async (root) => {
    const logs: LogEntry[] = [];
    const { pool, insertedRows } = createPool(false);
    let canceled = false;

    // 404 の応答本文は使わずに破棄する。
    await withFetch(async () => {
      const stream = repeatedChunkStream(new Uint8Array(MIB), 4, () => {
        canceled = true;
      }, false);
      return new Response(stream, { status: 404 });
    }, async () => {
      await archiveMessageAttachmentsFromDiscordPostgres(
        pool,
        root,
        createMessage("http://example.test/attachment"),
        createLogger(logs),
      );
    });

    assert.equal(canceled, true);
    assert.equal(insertedRows.length, 0);
    assert.deepEqual(await listDirIfExists(guildDir(root)), []);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, "warn");
    assert.equal(logs[0].message, "attachment archive fetch failed");
    assert.equal(logs[0].fields.status, 404);
  });
});

test("本文の受信中に失敗したら一時ファイルも正規ファイルも残さない", async () => {
  await withTempRoot(async (root) => {
    const logs: LogEntry[] = [];
    const { pool, insertedRows } = createPool(false);

    // 最初のチャンクのあとで本文を切断する。
    await withFetch(async () => {
      let pullCount = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pullCount += 1;
          if (pullCount === 1) {
            controller.enqueue(new TextEncoder().encode("partial-content"));
            return;
          }
          controller.error(new Error("body cut"));
        },
      });
      return new Response(stream, { status: 200 });
    }, async () => {
      await archiveMessageAttachmentsFromDiscordPostgres(
        pool,
        root,
        createMessage("http://example.test/attachment"),
        createLogger(logs),
      );
    });

    assert.equal(insertedRows.length, 0);
    assert.deepEqual(await listDirIfExists(guildDir(root)), []);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, "warn");
    assert.equal(logs[0].message, "attachment archive error");
    assert.ok(logs[0].fields.err instanceof Error);
    assert.equal(logs[0].fields.err.message, "body cut");
  });
});

test("本文を受信している間もタイムアウトが効き、一時ファイルを残さない", async () => {
  await withTempRoot(async (root) => {
    const logs: LogEntry[] = [];
    const { pool, insertedRows } = createPool(false);
    const originalTimeout = AbortSignal.timeout;
    const abortController = new AbortController();
    const timeoutError = new DOMException(
      "The operation was aborted due to timeout",
      "TimeoutError",
    );
    let requestedTimeoutMs = -1;

    AbortSignal.timeout = (ms: number): AbortSignal => {
      requestedTimeoutMs = ms;
      return abortController.signal;
    };
    try {
      // 1 チャンク受信したあと、タイムアウトの中断で本文をエラーにする。
      await withFetch(async (_input, init) => {
        const signal = init?.signal;
        assert.ok(signal);
        let pullCount = 0;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            signal.addEventListener("abort", () => {
              controller.error(signal.reason);
            }, { once: true });
          },
          pull(controller) {
            pullCount += 1;
            if (pullCount === 1) {
              controller.enqueue(new TextEncoder().encode("partial-content"));
              return;
            }
            abortController.abort(timeoutError);
          },
        });
        return new Response(stream, { status: 200 });
      }, async () => {
        await archiveMessageAttachmentsFromDiscordPostgres(
          pool,
          root,
          createMessage("http://example.test/attachment"),
          createLogger(logs),
        );
      });
    } finally {
      AbortSignal.timeout = originalTimeout;
    }

    assert.equal(requestedTimeoutMs, 45_000);
    assert.equal(insertedRows.length, 0);
    assert.deepEqual(await listDirIfExists(guildDir(root)), []);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, "warn");
    assert.equal(logs[0].message, "attachment archive error");
    const err = logs[0].fields.err;
    assert.ok(err instanceof Error);
    assert.equal(err.name, "TimeoutError");
    assert.equal(err.message, "The operation was aborted due to timeout");
  });
});

test("同じ添付を同時に処理しても一時ファイル名が重ならず正しいファイルを残す", async () => {
  await withTempRoot(async (root) => {
    const logs: LogEntry[] = [];
    const { pool, insertedRows } = createPool(false);
    const firstA = new TextEncoder().encode("A".repeat(1024));
    const secondA = new TextEncoder().encode("a".repeat(1024));
    const firstB = new TextEncoder().encode("B".repeat(1024));
    const secondB = new TextEncoder().encode("b".repeat(1024));
    const payloadA = Buffer.concat([firstA, secondA]);
    const payloadB = Buffer.concat([firstB, secondB]);
    let firstChunkPulls = 0;
    let releaseSecondChunks: (() => void) | undefined;
    const bothFirstChunksPulled = new Promise<void>((resolve) => {
      releaseSecondChunks = resolve;
    });

    // 2 つの応答の書き込みを交互に進め、一時ファイル名の衝突を検出しやすくする。
    const createInterleavedStream = (first: Uint8Array, second: Uint8Array) => {
      let state = 0;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (state === 0) {
            state = 1;
            controller.enqueue(first);
            firstChunkPulls += 1;
            if (firstChunkPulls === 2) {
              releaseSecondChunks?.();
            }
            return;
          }
          if (state === 1) {
            state = 2;
            await bothFirstChunksPulled;
            controller.enqueue(second);
            controller.close();
          }
        },
      });
    };
    let fetchCalls = 0;

    await withFetch(async () => {
      fetchCalls += 1;
      const isFirst = fetchCalls === 1;
      const stream = isFirst
        ? createInterleavedStream(firstA, secondA)
        : createInterleavedStream(firstB, secondB);
      return new Response(stream, { status: 200 });
    }, async () => {
      await Promise.all([
        archiveMessageAttachmentsFromDiscordPostgres(
          pool,
          root,
          createMessage("http://example.test/same"),
          createLogger(logs),
        ),
        archiveMessageAttachmentsFromDiscordPostgres(
          pool,
          root,
          createMessage("http://example.test/same"),
          createLogger(logs),
        ),
      ]);
    });

    assert.deepEqual(logs, []);
    assert.equal(insertedRows.length, 2);
    const savedShas = insertedRows.map((row) => String(row[8])).sort();
    assert.deepEqual(savedShas, [sha256Hex(payloadA), sha256Hex(payloadB)].sort());
    const saved = await readFile(attachmentPath(root));
    assert.ok(saved.equals(payloadA) || saved.equals(payloadB));
    assert.deepEqual(await listDirIfExists(guildDir(root)), ["222_333.mp4"]);
  });
});

test("片方が途中で失敗しても、同時に保存された正しいファイルを消さない", async () => {
  await withTempRoot(async (root) => {
    const logs: LogEntry[] = [];
    const insertedRows: unknown[][] = [];
    const successPayload = new TextEncoder().encode("complete-success-content");
    let releaseFailure: (() => void) | undefined;
    const successInserted = new Promise<void>((resolve) => {
      releaseFailure = resolve;
    });
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes("INSERT INTO message_log_attachment_files")) {
          insertedRows.push(params ?? []);
          releaseFailure?.();
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      },
    } as unknown as Pool;

    // 成功側の登録後に失敗側を切断し、既存ファイルが残ることを確かめる。
    let fetchCalls = 0;
    await withFetch(async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(successPayload);
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      let pullCount = 0;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          pullCount += 1;
          if (pullCount === 1) {
            controller.enqueue(new TextEncoder().encode("partial-content"));
            return;
          }
          await successInserted;
          controller.error(new Error("body cut"));
        },
      });
      return new Response(stream, { status: 200 });
    }, async () => {
      await Promise.all([
        archiveMessageAttachmentsFromDiscordPostgres(
          pool,
          root,
          createMessage("http://example.test/same"),
          createLogger(logs),
        ),
        archiveMessageAttachmentsFromDiscordPostgres(
          pool,
          root,
          createMessage("http://example.test/same"),
          createLogger(logs),
        ),
      ]);
    });

    assert.equal(insertedRows.length, 1);
    const saved = await readFile(attachmentPath(root));
    assert.deepEqual(saved, Buffer.from(successPayload));
    assert.deepEqual(await listDirIfExists(guildDir(root)), ["222_333.mp4"]);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, "warn");
    assert.equal(logs[0].message, "attachment archive error");
    assert.ok(logs[0].fields.err instanceof Error);
    assert.equal(logs[0].fields.err.message, "body cut");
  });
});

test("既存の正しいファイルがあるときに失敗してもファイルを消さない", async () => {
  await withTempRoot(async (root) => {
    const logs: LogEntry[] = [];
    const { pool, insertedRows } = createPool(false);
    const existing = Buffer.from("existing-complete-content");
    await mkdir(guildDir(root), { recursive: true });
    await writeFile(attachmentPath(root), existing);

    // 既存ファイルがある状態で本文の受信に失敗させる。
    await withFetch(async () => {
      let pullCount = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pullCount += 1;
          if (pullCount === 1) {
            controller.enqueue(new TextEncoder().encode("partial-content"));
            return;
          }
          controller.error(new Error("body cut"));
        },
      });
      return new Response(stream, { status: 200 });
    }, async () => {
      await archiveMessageAttachmentsFromDiscordPostgres(
        pool,
        root,
        createMessage("http://example.test/attachment"),
        createLogger(logs),
      );
    });

    assert.equal(insertedRows.length, 0);
    assert.deepEqual(await readFile(attachmentPath(root)), existing);
    assert.deepEqual(await listDirIfExists(guildDir(root)), ["222_333.mp4"]);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, "warn");
    assert.equal(logs[0].message, "attachment archive error");
  });
});
