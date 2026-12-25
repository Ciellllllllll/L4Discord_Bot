import type { CoreDeps } from "../../core/deps.js";
import { nowIso } from "../../core/db/nowIso.js";
import type { AutoModSettings } from "./autoModerationTypes.js";

function defaultModlogChannelId(ctx: Pick<CoreDeps, "config">): string {
  const c = ctx.config;
  return String(c.MOD_LOG_CHANNEL_ID || c.LOGGER_CHANNEL_ID || c.LOG_CHANNEL_ID || "").trim();
}

export function getDefaultAutoModSettings(ctx: Pick<CoreDeps, "config">): AutoModSettings {
  const modlogChannelId = defaultModlogChannelId(ctx);
  return {
    enabled: true,
    linkBlock: false,
    inviteBlock: false,
    spamBlock: true,
    spamWindowSec: 8,
    spamThreshold: 6,
    timeoutSec: 600,
    modlogChannelId: /^\d+$/.test(modlogChannelId) ? modlogChannelId : "",
  };
}

function normalizeStored(raw: unknown): Partial<AutoModSettings> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const next: Partial<AutoModSettings> = { ...raw };
  if (next.modlogChannelId !== undefined) {
    next.modlogChannelId = String(next.modlogChannelId).trim();
  }
  return next;
}

function parseRowData(data: unknown): Partial<AutoModSettings> {
  try {
    const raw = typeof data === "string" ? (JSON.parse(data) as unknown) : data;
    return normalizeStored(raw);
  } catch {
    return {};
  }
}

export async function getMergedAutoModSettings(ctx: Pick<CoreDeps, "config" | "automodDb">, guildId: string): Promise<AutoModSettings> {
  const row = await ctx.automodDb
    .selectFrom("automod_guild_settings")
    .selectAll()
    .where("guild_id", "=", guildId)
    .executeTakeFirst();
  const stored = row ? parseRowData(row.data) : {};
  const defaults = getDefaultAutoModSettings(ctx);
  return {
    ...defaults,
    ...stored,
  };
}

export async function updateAutoModSettings(
  ctx: Pick<CoreDeps, "config" | "automodDb">,
  guildId: string,
  patch: Partial<AutoModSettings>,
): Promise<AutoModSettings> {
  const current = await getMergedAutoModSettings(ctx, guildId);
  const next: AutoModSettings = {
    ...current,
    ...patch,
  };

  await ctx.automodDb
    .insertInto("automod_guild_settings")
    .values({
      guild_id: guildId,
      data: JSON.stringify(next) as unknown as Record<string, unknown>,
      updated_at: nowIso() as unknown as Date,
    })
    .onConflict((oc) =>
      oc.column("guild_id").doUpdateSet({
        data: JSON.stringify(next) as unknown as Record<string, unknown>,
        updated_at: nowIso() as unknown as Date,
      }),
    )
    .execute();

  return next;
}
