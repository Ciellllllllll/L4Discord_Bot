import assert from "node:assert/strict";
import test from "node:test";
import type { PgQueryable } from "../../core/db/postgres.js";
import { PostgresModelTrackerRepository } from "./modelTrackerRepository.js";
import type { TrackedModel } from "./modelTrackerTypes.js";

type QueryHandler = (sql: string, params: readonly unknown[]) => {
  rows?: unknown[];
  rowCount?: number;
};

// 送られた SQL を記録し、テストごとに決めた結果を返す偽の DB。
function createFakePool(handler: QueryHandler) {
  const queries: { sql: string; params: readonly unknown[] }[] = [];
  const pool = {
    query: async (sql: string, params: readonly unknown[] = []) => {
      const normalized = sql.replace(/\s+/g, " ").trim();
      queries.push({ sql: normalized, params });
      const result = handler(normalized, params);
      return {
        rows: result.rows ?? [],
        rowCount: result.rowCount ?? result.rows?.length ?? 0,
      };
    },
  };
  return { pool: pool as unknown as PgQueryable, queries };
}

// テスト用に最小限のモデルを作る。
function trackedModel(vendor: string, modelId: string): TrackedModel {
  return { key: `${vendor}:${modelId}`, vendor, modelId, name: null, url: null };
}

test("hasBaseline caches recorded sources and does not cache missing ones", async () => {
  let recordedSourceId: string | null = null;
  const { pool, queries } = createFakePool((sql, params) => {
    assert.match(sql, /^SELECT 1 FROM model_tracker_sources/);
    return params[0] === recordedSourceId ? { rowCount: 1 } : { rowCount: 0 };
  });
  const repo = new PostgresModelTrackerRepository(pool);

  // 未記録の結果は覚えないので、呼ぶたびに問い合わせる
  assert.equal(await repo.hasBaseline("source-a"), false);
  assert.equal(await repo.hasBaseline("source-a"), false);
  assert.equal(queries.length, 2);

  // 記録済みと分かった情報源は、次回から DB へ問い合わせない
  recordedSourceId = "source-a";
  assert.equal(await repo.hasBaseline("source-a"), true);
  assert.equal(await repo.hasBaseline("source-a"), true);
  assert.equal(queries.length, 3);

  // 別の情報源は、同じリポジトリでも個別に問い合わせる
  recordedSourceId = "source-b";
  assert.equal(await repo.hasBaseline("source-b"), true);
  assert.equal(await repo.hasBaseline("source-b"), true);
  assert.equal(queries.length, 4);
});

test("hasBaseline asks the database again after a failed select", async () => {
  let shouldFail = true;
  const { pool, queries } = createFakePool(() => {
    if (shouldFail) {
      shouldFail = false;
      throw new Error("database unavailable");
    }
    return { rowCount: 1 };
  });
  const repo = new PostgresModelTrackerRepository(pool);

  await assert.rejects(repo.hasBaseline("source-a"), /database unavailable/);
  assert.equal(await repo.hasBaseline("source-a"), true);
  assert.equal(await repo.hasBaseline("source-a"), true);
  assert.equal(queries.length, 2);
});

test("recordSourceModels caches the baseline after it is saved", async () => {
  const savedBaselines = new Set<string>();
  const { pool, queries } = createFakePool((sql, params) => {
    if (sql.startsWith("SELECT 1 FROM model_tracker_sources")) {
      const isSaved = savedBaselines.has(String(params[0]));
      return { rowCount: isSaved ? 1 : 0 };
    }
    if (sql.startsWith("INSERT INTO model_tracker_models")) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith("INSERT INTO model_tracker_sources")) {
      savedBaselines.add(String(params[0]));
      return { rowCount: 1 };
    }
    throw new Error(`unexpected query: ${sql}`);
  });
  const repo = new PostgresModelTrackerRepository(pool);

  const recorded = await repo.recordSourceModels(
    "source-a",
    [trackedModel("xai", "grok-5")],
    false,
  );
  assert.deepEqual(recorded, []);

  // recordSourceModels で初回の記録が済んだので、hasBaseline は SELECT しない
  const queryCount = queries.length;
  assert.equal(await repo.hasBaseline("source-a"), true);
  assert.equal(queries.length, queryCount);
});

test("recordSourceModels does not cache a baseline whose save failed", async () => {
  const savedBaselines = new Set<string>();
  let shouldFailInsert = true;
  const { pool, queries } = createFakePool((sql, params) => {
    if (sql.startsWith("SELECT 1 FROM model_tracker_sources")) {
      return { rowCount: savedBaselines.has(String(params[0])) ? 1 : 0 };
    }
    if (sql.startsWith("INSERT INTO model_tracker_models")) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith("INSERT INTO model_tracker_sources")) {
      if (shouldFailInsert) {
        shouldFailInsert = false;
        throw new Error("insert baseline failed");
      }
      savedBaselines.add(String(params[0]));
      return { rowCount: 1 };
    }
    throw new Error(`unexpected query: ${sql}`);
  });
  const repo = new PostgresModelTrackerRepository(pool);

  await assert.rejects(
    repo.recordSourceModels("source-a", [trackedModel("xai", "grok-5")], false),
    /insert baseline failed/,
  );

  // 失敗したのでキャッシュされず、次の hasBaseline は DB へ問い合わせる
  assert.equal(await repo.hasBaseline("source-a"), false);
  assert.equal(
    queries.filter(({ sql }) => sql.startsWith("SELECT 1 FROM model_tracker_sources")).length,
    1,
  );
});

test("recordSourceModels does not cache a baseline whose old models were not marked", async () => {
  const savedBaselines = new Set<string>();
  let shouldFailUpdate = true;
  const { pool } = createFakePool((sql, params) => {
    if (sql.startsWith("UPDATE model_tracker_models")) {
      if (shouldFailUpdate) {
        shouldFailUpdate = false;
        throw new Error("mark released failed");
      }
      return { rowCount: 1 };
    }
    if (sql.startsWith("SELECT 1 FROM model_tracker_sources")) {
      return { rowCount: savedBaselines.has(String(params[0])) ? 1 : 0 };
    }
    if (sql.startsWith("INSERT INTO model_tracker_models")) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith("INSERT INTO model_tracker_sources")) {
      savedBaselines.add(String(params[0]));
      return { rowCount: 1 };
    }
    throw new Error(`unexpected query: ${sql}`);
  });
  const repo = new PostgresModelTrackerRepository(pool);

  await assert.rejects(
    repo.recordSourceModels(
      "source-a",
      [trackedModel("xai", "grok-5")],
      false,
      ["xai:grok-4"],
    ),
    /mark released failed/,
  );

  // 印付けに失敗した回は初回完了も保存されていないので、キャッシュしない
  assert.equal(await repo.hasBaseline("source-a"), false);
});

test("markReleased sends no query for an empty list", async () => {
  const { pool, queries } = createFakePool(() => ({ rowCount: 1 }));
  const repo = new PostgresModelTrackerRepository(pool);

  await repo.markReleased([]);
  assert.equal(queries.length, 0);

  await repo.markReleased(["xai:grok-5"]);
  assert.equal(queries.length, 1);
  assert.match(queries[0]!.sql, /^UPDATE model_tracker_models SET released_at/);
  assert.deepEqual(queries[0]!.params, [["xai:grok-5"]]);
});

test("recordBaselinedSourceModelsBatch inserts multiple sources in one query with first-source priority", async () => {
  const shared = trackedModel("google", "gemini-9");
  const firstOnly = trackedModel("xai", "grok-5");
  const secondOnly = trackedModel("meta", "muse-2");
  const { pool, queries } = createFakePool((sql, params) => {
    assert.match(sql, /^INSERT INTO model_tracker_models \(model_key, vendor, model_id, source_id\)/);
    assert.match(sql, /FROM unnest\(\$1::text\[\], \$2::text\[\], \$3::text\[\], \$4::text\[\]\)/);
    assert.match(sql, /ON CONFLICT \(model_key\) DO NOTHING RETURNING model_key, source_id$/);
    assert.deepEqual(params[0], [firstOnly.key, shared.key, secondOnly.key]);
    assert.deepEqual(params[3], ["source-a", "source-a", "source-b"]);
    return {
      rows: [
        { model_key: secondOnly.key, source_id: "source-b" },
        { model_key: shared.key, source_id: "source-a" },
        { model_key: firstOnly.key, source_id: "source-a" },
      ],
      rowCount: 3,
    };
  });
  const repo = new PostgresModelTrackerRepository(pool);

  const recorded = await repo.recordBaselinedSourceModelsBatch([
    { sourceId: "source-a", models: [firstOnly, shared] },
    { sourceId: "source-b", models: [shared, secondOnly] },
  ]);

  // 同じ model_key は先の情報源だけに渡り、DB が返した順ではなく元の並び順で復元する
  assert.equal(queries.length, 1);
  assert.deepEqual(recorded.get("source-a"), [firstOnly, shared]);
  assert.deepEqual(recorded.get("source-b"), [secondOnly]);
  assert.equal(recorded.has("source-c"), false);
});

test("recordBaselinedSourceModelsBatch returns only models inserted by this query", async () => {
  const existing = trackedModel("google", "gemini-8");
  const added = trackedModel("xai", "grok-5");
  const { pool, queries } = createFakePool(() => ({
    rows: [{ model_key: added.key, source_id: "source-a" }],
    rowCount: 1,
  }));
  const repo = new PostgresModelTrackerRepository(pool);

  const recorded = await repo.recordBaselinedSourceModelsBatch([
    { sourceId: "source-a", models: [existing, added] },
  ]);

  assert.equal(queries.length, 1);
  assert.deepEqual(recorded.get("source-a"), [added]);
});

test("recordBaselinedSourceModelsBatch returns an empty map without querying for empty input", async () => {
  const { pool, queries } = createFakePool(() => {
    throw new Error("unexpected query");
  });
  const repo = new PostgresModelTrackerRepository(pool);

  assert.equal((await repo.recordBaselinedSourceModelsBatch([])).size, 0);
  assert.equal(
    (await repo.recordBaselinedSourceModelsBatch([{ sourceId: "source-a", models: [] }])).size,
    0,
  );
  assert.equal(queries.length, 0);
});
