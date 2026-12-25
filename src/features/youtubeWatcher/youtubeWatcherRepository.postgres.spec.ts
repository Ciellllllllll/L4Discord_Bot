import assert from "node:assert/strict";
import { createPgPool } from "../../core/db/postgres.js";
import { getOptionalPostgresTestUrl } from "../../test/postgresTestEnv.js";
import { ensurePostgresYouTubeWatcherSchema, PostgresYouTubeWatcherRepository } from "./youtubeWatcherRepository.js";

const connectionString = getOptionalPostgresTestUrl("TEST_DATABASE_URL", "youtubeWatcherRepository.postgres.spec.ts");
if (connectionString) {
  const schema = `youtube_watcher_${process.pid}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
  const pool = await createPgPool(connectionString, schema);

  try {
    await ensurePostgresYouTubeWatcherSchema(pool);
    const repo = new PostgresYouTubeWatcherRepository(pool);
    const addSubscription = (youtubeChannelId: string) => repo.add({
      guildId: "g",
      youtubeChannelId,
      sourceUrl: `https://www.youtube.com/channel/${youtubeChannelId}`,
      discordChannelId: "c",
    });
    const watched = await addSubscription("watched");
    const other = await addSubscription("other");

    // xmin は行を書き換えたトランザクションの番号。変わらなければ、行は書き換えられていない
    const readRow = async (id: string) => {
      const result = await pool.query(
        "SELECT last_error, updated_at::text, xmin::text FROM youtube_watch_subscriptions WHERE id = $1",
        [id],
      );
      return result.rows[0];
    };
    const otherBefore = await readRow(other.id);

    // 同じ値（NULL を含む）の繰り返しでは書き換えず、値が変わったときだけ書き換える
    let previous = await readRow(watched.id);
    for (const { error, isRewritten } of [
      { error: null, isRewritten: false },
      { error: "http_500", isRewritten: true },
      { error: "http_500", isRewritten: false },
      { error: "http_404", isRewritten: true },
      { error: null, isRewritten: true },
      { error: null, isRewritten: false },
    ]) {
      await repo.setError(watched.id, error);
      const current = await readRow(watched.id);
      assert.equal(current.last_error, error);
      assert.equal(current.xmin !== previous.xmin, isRewritten);
      assert.equal(current.updated_at !== previous.updated_at, isRewritten);
      previous = current;
    }
    assert.deepEqual(await readRow(other.id), otherBefore);

    // 停止した監視は、更新時刻が最も新しくても有効な監視より後ろに並ぶ
    await addSubscription("disabled");
    await repo.disable("g", "disabled", "c");
    const listChannelIds = async (enabledOnly?: boolean) =>
      (await repo.list("g", enabledOnly)).map((subscription) => subscription.youtubeChannelId);
    assert.deepEqual(await listChannelIds(), ["watched", "other", "disabled"]);
    assert.deepEqual(await listChannelIds(true), ["watched", "other"]);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    await pool.end();
  }
}
