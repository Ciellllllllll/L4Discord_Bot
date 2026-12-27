import { sql } from "kysely";
import type { PgQueryable } from "../../core/db/postgres.js";
import type { CoreDeps } from "../../core/deps.js";
import { nowIso } from "../../core/db/nowIso.js";

// スタンプ利用回数の保存と集計。

export type StampUsageItem = {
  id: string;
  name: string;
};

export type StampUsageDelta = StampUsageItem & {
  count?: number;
};

const STAMP_USAGE_UPSERT_CHUNK_SIZE = 500;

function normalizeCount(count: number): bigint {
  return BigInt(Math.max(1, Math.trunc(count)));
}

// 複数のスタンプ利用回数を、絵文字ごとに1行ずつまとめて加算する。
export async function incrementStampUsages(
  ctx: Pick<CoreDeps, "db">,
  guildId: string,
  userId: string,
  items: readonly StampUsageDelta[],
): Promise<void> {
  // 同じ絵文字 ID を1つの INSERT 文で2回更新すると PostgreSQL がエラーにするため、先に1件へ集約する
  const byId = new Map<string, StampUsageItem & { count: bigint }>();
  for (const item of items) {
    const amount = normalizeCount(item.count ?? 1);
    const current = byId.get(item.id);
    if (current) {
      current.count += amount;
      current.name = item.name;
      continue;
    }
    byId.set(item.id, { id: item.id, name: item.name, count: amount });
  }
  if (byId.size === 0) {
    return;
  }

  // 大量の絵文字でもパラメータ数が PostgreSQL の上限を超えないよう、件数ごとに分けて送る
  const now = nowIso() as unknown as Date;
  const entries = [...byId.values()];
  for (let start = 0; start < entries.length; start += STAMP_USAGE_UPSERT_CHUNK_SIZE) {
    const chunk = entries.slice(start, start + STAMP_USAGE_UPSERT_CHUNK_SIZE);
    await ctx.db
      .insertInto("stamp_usage")
      .values(
        chunk.map((entry) => ({
          guild_id: guildId,
          user_id: userId,
          emoji_id: entry.id,
          emoji_name: entry.name.slice(0, 128),
          count: entry.count,
          updated_at: now,
        })),
      )
      .onConflict((oc) =>
        oc.columns(["guild_id", "user_id", "emoji_id"]).doUpdateSet({
          count: sql`stamp_usage.count + excluded.count`,
          emoji_name: sql`excluded.emoji_name`,
          updated_at: sql`excluded.updated_at`,
        }),
      )
      .execute();
  }
}

// スタンプ利用回数を加算する。
export async function incrementStampUsage(
  ctx: Pick<CoreDeps, "db">,
  guildId: string,
  userId: string,
  item: StampUsageItem,
  count = 1,
): Promise<void> {
  await incrementStampUsages(ctx, guildId, userId, [{ ...item, count }]);
}

// スタンプ利用ランキング: サーバー内の利用回数が多い順に、上位10人を集計する。
export async function listTopStampUsers(
  ctx: Pick<CoreDeps, "db">,
  guildId: string,
): Promise<{ user_id: string; total: string }[]> {
  return ctx.db
    .selectFrom("stamp_usage")
    .select(["user_id", sql<string>`cast(sum(count) as text)`.as("total")])
    .where("guild_id", "=", guildId)
    .groupBy("user_id")
    .orderBy(sql`sum(count)`, "desc")
    .limit(10)
    .execute();
}

export type UserStampUsageRow = {
  emoji_id: string;
  emoji_name: string;
  usage_count: string;
};

// 対象ユーザーのスタンプ利用回数上位5件を数値降順で取得する。
export async function queryTopUserStampUsageRows(
  mainPgPool: PgQueryable,
  params: { guildId: string; userId: string },
): Promise<UserStampUsageRow[]> {
  const stampRows = await mainPgPool.query<UserStampUsageRow>(
    `
      SELECT emoji_id, emoji_name, stamp_usage.count::text AS usage_count
      FROM stamp_usage
      WHERE guild_id = $1 AND user_id = $2
      ORDER BY stamp_usage.count DESC
      LIMIT 5
    `,
    [params.guildId, params.userId],
  );
  return stampRows.rows;
}
