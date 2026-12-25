import type { CoreDeps } from "../../core/deps.js";
import { getGuildSettingsData } from "../../core/guildSettings.js";
import { nowIso } from "../../core/db/nowIso.js";
import { invalidateAutoModSettingsCache } from "./autoModerationSettings.js";

// 旧 guild_settings.data.automod_settings から専用 DB へ 1 回だけ移行（行が無い場合のみ）。

export async function copyAutomodFromGuildSettingsIfMissing(ctx: Pick<CoreDeps, "automodDb" | "db">, guildId: string): Promise<void> {
  const existing = await ctx.automodDb
    .selectFrom("automod_guild_settings")
    .select("guild_id")
    .where("guild_id", "=", guildId)
    .executeTakeFirst();
  if (existing) return;

  const gs = await getGuildSettingsData(ctx.db, guildId);
  const raw = (gs as { automod_settings?: unknown }).automod_settings;
  if (raw === undefined || raw === null) return;
  if (typeof raw !== "object" || Array.isArray(raw)) return;

  await ctx.automodDb
    .insertInto("automod_guild_settings")
    .values({
      guild_id: guildId,
      data: JSON.stringify(raw) as unknown as Record<string, unknown>,
      updated_at: nowIso() as unknown as Date,
    })
    .execute();

  invalidateAutoModSettingsCache(ctx.automodDb, guildId);
}
