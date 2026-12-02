import { sql } from "kysely";
import type { CoreDeps } from "../../core/deps.js";
import { nowIso } from "../../core/db/nowIso.js";

// スタンプ利用回数の保存と集計。

export type StampUsageItem = {
  id: string;
  name: string;
};

function normalizeCount(count: number): bigint {
  return BigInt(Math.max(1, Math.trunc(count)));
}

// スタンプ利用回数を加算する。
export async function incrementStampUsage(
  ctx: Pick<CoreDeps, "db">,
  guildId: string,
  userId: string,
  item: StampUsageItem,
  count = 1,
): Promise<void> {
  const now = nowIso() as unknown as Date;
  const amount = normalizeCount(count);
  const name = item.name.slice(0, 128);

  await ctx.db
    .insertInto("stamp_usage")
    .values({
      guild_id: guildId,
      user_id: userId,
      emoji_id: item.id,
      emoji_name: name,
      count: amount,
      updated_at: now,
    })
    .onConflict((oc) =>
      oc.columns(["guild_id", "user_id", "emoji_id"]).doUpdateSet({
        count: sql`stamp_usage.count + ${amount}`,
        emoji_name: name,
        updated_at: now,
      }),
    )
    .execute();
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
