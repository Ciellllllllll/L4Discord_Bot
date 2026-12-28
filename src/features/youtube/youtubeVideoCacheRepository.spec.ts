import assert from "node:assert/strict";
import test from "node:test";
import {
  migratePostgresYouTubeVideoCacheReferences,
  PostgresYouTubeVideoCacheRepository,
} from "./youtubeVideoCacheRepository.js";

test("video cache reference migration creates durable message references and backfills sent posts", async () => {
  const queries: string[] = [];
  const pool = {
    query: async (sql: string) => {
      queries.push(sql.replace(/\s+/g, " ").trim());
      return { rows: [], rowCount: 0 };
    },
  };
  await migratePostgresYouTubeVideoCacheReferences(pool as never);
  const sql = queries.join("\n");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS youtube_video_cache_references/);
  assert.match(sql, /message_id text PRIMARY KEY/);
  assert.match(sql, /media_mode text NOT NULL CHECK \(media_mode IN \('vps', 'google', 'none'\)\)/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_youtube_video_cache_references_video_mode/);
  assert.match(sql, /FROM youtube_watch_posts p JOIN youtube_watch_subscriptions s ON s\.id = p\.subscription_id/);
  assert.match(sql, /p\.status = 'sent' AND p\.discord_message_id IS NOT NULL/);
  assert.match(sql, /WHEN p\.durable_media_url IS NOT NULL AND p\.durable_media_url <> '' THEN 'vps' ELSE 'none'/);
  assert.match(sql, /ON CONFLICT \(message_id\) DO UPDATE SET video_id = EXCLUDED\.video_id, guild_id = EXCLUDED\.guild_id, channel_id = EXCLUDED\.channel_id, youtube_url = EXCLUDED\.youtube_url, media_mode = EXCLUDED\.media_mode, last_error = EXCLUDED\.last_error, updated_at = EXCLUDED\.updated_at/);
  assert.doesNotMatch(sql, /ON CONFLICT \(message_id\) DO NOTHING/);
});

test("video cache references can be saved, retrieved by video and media mode, updated, and deleted", async () => {
  const calls: Array<{ sql: string; params: unknown[] | undefined }> = [];
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
      if (sql.includes("FROM youtube_video_cache_references") && sql.includes("video_id = $1")) {
        return { rows: [{
          message_id: "message-1",
          video_id: "video-1",
          guild_id: "guild-1",
          channel_id: "channel-1",
          youtube_url: "https://www.youtube.com/watch?v=video-1",
          media_mode: "none",
          last_error: null,
          created_at: new Date("2026-08-10T00:00:00Z"),
          updated_at: new Date("2026-08-10T00:00:00Z"),
        }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  };
  const repo = new PostgresYouTubeVideoCacheRepository(pool as never);
  await repo.upsertVideoCacheReference({
    messageId: "message-1",
    videoId: "video-1",
    guildId: "guild-1",
    channelId: "channel-1",
    youtubeUrl: "https://www.youtube.com/watch?v=video-1",
    mediaMode: "none",
    lastError: null,
  });
  assert.deepEqual(calls.at(-1)?.params, [
    "message-1", "video-1", "guild-1", "channel-1", "https://www.youtube.com/watch?v=video-1", "none", null,
  ]);
  assert.deepEqual(await repo.listVideoCacheReferences("video-1", "none"), [{
    messageId: "message-1",
    videoId: "video-1",
    guildId: "guild-1",
    channelId: "channel-1",
    youtubeUrl: "https://www.youtube.com/watch?v=video-1",
    mediaMode: "none",
    lastError: null,
    createdAt: "2026-08-10T00:00:00.000Z",
    updatedAt: "2026-08-10T00:00:00.000Z",
  }]);
  assert.deepEqual(calls.at(-1)?.params, ["video-1", "none"]);
  await repo.updateVideoCacheReferenceMedia("message-1", "google", "cache unavailable");
  assert.deepEqual(calls.at(-1)?.params, ["google", "cache unavailable", "message-1"]);
  await repo.deleteVideoCacheReference("message-1");
  assert.deepEqual(calls.at(-1)?.params, ["message-1"]);
});

test("due GoogleVideo retries select only pending none references older than the cutoff", async () => {
  const calls: Array<{ sql: string; params: unknown[] | undefined }> = [];
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
      return { rows: [{
        message_id: "message-pending",
        video_id: "video-pending",
        guild_id: "guild-1",
        channel_id: "channel-1",
        youtube_url: "https://www.youtube.com/watch?v=video-pending",
        media_mode: "none",
        last_error: "googlevideo_pending:timeout",
        created_at: new Date("2026-08-16T00:00:00Z"),
        updated_at: new Date("2026-08-17T00:00:00Z"),
      }], rowCount: 1 };
    },
  };
  const repo = new PostgresYouTubeVideoCacheRepository(pool as never);
  const cutoff = new Date("2026-08-17T12:00:00Z");
  assert.equal((await repo.listDueGoogleVideoRetries(cutoff, 100))[0]?.messageId, "message-pending");
  assert.match(calls[0]!.sql, /media_mode = 'none'/);
  assert.match(calls[0]!.sql, /LEFT\(last_error, char_length\(\$1\)\) = \$1/);
  assert.match(calls[0]!.sql, /updated_at <= \$2/);
  assert.match(calls[0]!.sql, /ORDER BY updated_at ASC LIMIT \$3/);
  assert.deepEqual(calls[0]!.params, ["googlevideo_pending:", cutoff, 100]);
});

test("VPS cache references can be retrieved for one video", async () => {
  const pool = {
    query: async () => ({ rows: [{
      message_id: "message-1", video_id: "video-1", guild_id: "guild-1", channel_id: "channel-1",
      youtube_url: "https://www.youtube.com/watch?v=video-1", media_mode: "vps", last_error: null,
      created_at: new Date("2026-08-10T00:00:00Z"), updated_at: new Date("2026-08-10T00:00:00Z"),
    }], rowCount: 1 }),
  };
  const repo = new PostgresYouTubeVideoCacheRepository(pool as never);
  assert.deepEqual(await repo.listVpsVideoCacheReferences("video-1"), [{
    messageId: "message-1", videoId: "video-1", guildId: "guild-1", channelId: "channel-1",
    youtubeUrl: "https://www.youtube.com/watch?v=video-1", mediaMode: "vps", lastError: null,
    createdAt: "2026-08-10T00:00:00.000Z", updatedAt: "2026-08-10T00:00:00.000Z",
  }]);
});

test("global cache lock runs its callback on one session and releases it", async () => {
  const calls: Array<{ sql: string; params: unknown[] | undefined }> = [];
  let released = false;
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
      return { rows: [], rowCount: 1 };
    },
    release: () => { released = true; },
  };
  let connectCalls = 0;
  const repo = new PostgresYouTubeVideoCacheRepository({
    query: client.query,
    connect: async () => { connectCalls += 1; return client; },
  } as never);
  const value = await repo.withVideoCacheLock(async (lockedRepo) => {
    assert.ok(lockedRepo instanceof PostgresYouTubeVideoCacheRepository);
    await lockedRepo.upsertVideoCacheReference({
      messageId: "message-locked",
      videoId: "video-locked",
      guildId: "guild-1",
      channelId: "channel-1",
      youtubeUrl: "https://www.youtube.com/watch?v=video-locked",
      mediaMode: "vps",
      lastError: null,
    });
    return "saved";
  });
  assert.equal(value, "saved");
  assert.equal(calls[0]?.sql, "SELECT pg_advisory_lock(hashtext('youtube_video_cache'))");
  assert.match(calls[1]?.sql ?? "", /INSERT INTO youtube_video_cache_references/);
  assert.equal(calls[2]?.sql, "SELECT pg_advisory_unlock(hashtext('youtube_video_cache'))");
  assert.equal(connectCalls, 1);
  assert.equal(released, true);
});

test("global cache session lock unlocks and releases the client when its callback fails", async () => {
  const calls: string[] = [];
  let released = false;
  let releaseError: unknown;
  const client = {
    query: async (sql: string) => {
      calls.push(sql);
      if (sql.includes("pg_advisory_unlock")) throw new Error("unlock failed");
      return { rows: [], rowCount: 0 };
    },
    release: (error?: unknown) => { released = true; releaseError = error; },
  };
  const repo = new PostgresYouTubeVideoCacheRepository({ connect: async () => client } as never);
  await assert.rejects(
    repo.withVideoCacheLock(async () => { throw new Error("save failed"); }),
    /save failed/,
  );
  assert.deepEqual(calls, [
    "SELECT pg_advisory_lock(hashtext('youtube_video_cache'))",
    "SELECT pg_advisory_unlock(hashtext('youtube_video_cache'))",
  ]);
  assert.equal(released, true);
  assert.match(String((releaseError as Error).message), /unlock failed/);
});

test("daily GoogleVideo retries use a session lock separate from VPS cache maintenance", async () => {
  const calls: string[] = [];
  let released = false;
  const client = {
    query: async (sql: string) => {
      calls.push(sql);
      return { rows: [], rowCount: 0 };
    },
    release: () => { released = true; },
  };
  const repo = new PostgresYouTubeVideoCacheRepository({ connect: async () => client } as never);
  await repo.withGoogleVideoRetryLock(async (lockedRepo) => {
    assert.ok(lockedRepo instanceof PostgresYouTubeVideoCacheRepository);
  });
  assert.deepEqual(calls, [
    "SELECT pg_advisory_lock(hashtext('youtube_googlevideo_retry'))",
    "SELECT pg_advisory_unlock(hashtext('youtube_googlevideo_retry'))",
  ]);
  assert.equal(released, true);
});

test("global cache session lock permits a compensation query after a callback SQL failure", async () => {
  const calls: string[] = [];
  let upsertAttempts = 0;
  const client = {
    query: async (sql: string) => {
      calls.push(sql.replace(/\s+/g, " ").trim());
      if (sql.includes("INSERT INTO youtube_video_cache_references") && ++upsertAttempts === 1) {
        throw new Error("first upsert failed");
      }
      return { rows: [], rowCount: 1 };
    },
    release: () => undefined,
  };
  const repo = new PostgresYouTubeVideoCacheRepository({ connect: async () => client } as never);
  await repo.withVideoCacheLock(async (lockedRepo) => {
    await assert.rejects(lockedRepo.upsertVideoCacheReference({
      messageId: "message-1", videoId: "video-1", guildId: "guild-1", channelId: "channel-1",
      youtubeUrl: "https://www.youtube.com/watch?v=video-1", mediaMode: "vps", lastError: null,
    }), /first upsert failed/);
    await lockedRepo.upsertVideoCacheReference({
      messageId: "message-1", videoId: "video-1", guildId: "guild-1", channelId: "channel-1",
      youtubeUrl: "https://www.youtube.com/watch?v=video-1", mediaMode: "google", lastError: "reference_save_error",
    });
  });
  assert.equal(upsertAttempts, 2);
  assert.equal(calls.at(-1), "SELECT pg_advisory_unlock(hashtext('youtube_video_cache'))");
});

test("same-name cache locks across repository instances keep only one pooled connection while waiting", async () => {
  let activeConnections = 0;
  let maxActiveConnections = 0;
  let connectCalls = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
  const events: string[] = [];
  const pool = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => {
      connectCalls += 1;
      activeConnections += 1;
      maxActiveConnections = Math.max(maxActiveConnections, activeConnections);
      return {
        query: async () => ({ rows: [], rowCount: 1 }),
        release: () => { activeConnections -= 1; },
      };
    },
  };
  const firstRepo = new PostgresYouTubeVideoCacheRepository(pool as never);
  const secondRepo = new PostgresYouTubeVideoCacheRepository(pool as never);

  const first = firstRepo.withVideoCacheLock(async () => {
    events.push("first:start");
    markFirstStarted();
    await firstGate;
    events.push("first:end");
  });
  await firstStarted;
  const second = secondRepo.withVideoCacheLock(async () => {
    events.push("second:start");
    return "second";
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connectCalls, 1);
  assert.equal(activeConnections, 1);
  assert.deepEqual(events, ["first:start"]);

  releaseFirst();
  assert.equal(await second, "second");
  await first;
  assert.equal(connectCalls, 2);
  assert.equal(maxActiveConnections, 1);
  assert.deepEqual(events, ["first:start", "first:end", "second:start"]);
});

test("a failed cache lock holder lets the next waiting call proceed", async () => {
  let activeConnections = 0;
  let maxActiveConnections = 0;
  let connectCalls = 0;
  let failFirst!: (error: Error) => void;
  const firstGate = new Promise<void>((_resolve, reject) => { failFirst = reject; });
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
  const pool = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => {
      connectCalls += 1;
      activeConnections += 1;
      maxActiveConnections = Math.max(maxActiveConnections, activeConnections);
      return {
        query: async () => ({ rows: [], rowCount: 1 }),
        release: () => { activeConnections -= 1; },
      };
    },
  };
  const firstRepo = new PostgresYouTubeVideoCacheRepository(pool as never);
  const secondRepo = new PostgresYouTubeVideoCacheRepository(pool as never);
  const first = firstRepo.withVideoCacheLock(async () => {
    markFirstStarted();
    await firstGate;
  });
  await firstStarted;
  const second = secondRepo.withVideoCacheLock(async () => "second");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connectCalls, 1);

  failFirst(new Error("first failed"));
  await assert.rejects(first, /first failed/);
  assert.equal(await second, "second");
  assert.equal(connectCalls, 2);
  assert.equal(maxActiveConnections, 1);
});

test("different cache lock names do not wait for each other", async () => {
  let activeConnections = 0;
  let connectCalls = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
  let markRetryStarted!: () => void;
  const retryStarted = new Promise<void>((resolve) => { markRetryStarted = resolve; });
  const pool = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => {
      connectCalls += 1;
      activeConnections += 1;
      return {
        query: async () => ({ rows: [], rowCount: 1 }),
        release: () => { activeConnections -= 1; },
      };
    },
  };
  const repo = new PostgresYouTubeVideoCacheRepository(pool as never);
  const first = repo.withVideoCacheLock(async () => {
    markFirstStarted();
    await firstGate;
    return "video";
  });
  await firstStarted;
  assert.equal(activeConnections, 1);

  const second = repo.withGoogleVideoRetryLock(async () => {
    markRetryStarted();
    return "retry";
  });
  const startedWhileFirstHolds = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 5_000);
    void retryStarted.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  releaseFirst();
  await first;
  assert.equal(startedWhileFirstHolds, true, "the other lock name should start without waiting");
  assert.equal(await second, "retry");
  assert.equal(connectCalls, 2);
});
