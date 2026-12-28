import type { Kysely } from "kysely";
import type { CoreDeps } from "../../core/deps.js";
import { nowIso } from "../../core/db/nowIso.js";
import type { AutomoderationDatabase } from "../../core/db/types.js";
import { SettingsCache } from "../../core/settingsCache.js";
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

export const AUTOMOD_SETTINGS_CACHE_TTL_MS = 30_000;

const autoModSettingsCache = new SettingsCache<AutoModSettings, Kysely<AutomoderationDatabase>>(
  AUTOMOD_SETTINGS_CACHE_TTL_MS,
);

async function readMergedAutoModSettings(
  ctx: Pick<CoreDeps, "config" | "automodDb">,
  guildId: string,
): Promise<AutoModSettings> {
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

export function invalidateAutoModSettingsCache(
  automodDb: Kysely<AutomoderationDatabase>,
  guildId: string,
): void {
  autoModSettingsCache.invalidate(automodDb, guildId);
}

export async function getMergedAutoModSettings(
  ctx: Pick<CoreDeps, "config" | "automodDb">,
  guildId: string,
  now: () => number = Date.now,
): Promise<AutoModSettings> {
  return autoModSettingsCache.get(
    ctx.automodDb,
    guildId,
    () => readMergedAutoModSettings(ctx, guildId),
    now,
  );
}

// 更新時の現在値はキャッシュを経由せず直読みし、同時更新でも最新行を使う。
export async function updateAutoModSettings(
  ctx: Pick<CoreDeps, "config" | "automodDb">,
  guildId: string,
  patch: Partial<AutoModSettings>,
): Promise<AutoModSettings> {
  const current = await readMergedAutoModSettings(ctx, guildId);
  const next: AutoModSettings = {
    ...current,
    ...patch,
  };

  await ctx.automodDb
    .insertInto("automod_guild_settings")
    .values({
      guild_id: guildId,
      data: JSON.stringify(next) as unknown as Record<string, unknown>,
      updated_at: nowIso(),
    })
    .onConflict((oc) =>
      oc.column("guild_id").doUpdateSet({
        data: JSON.stringify(next) as unknown as Record<string, unknown>,
        updated_at: nowIso(),
      }),
    )
    .execute();

  invalidateAutoModSettingsCache(ctx.automodDb, guildId);
  return next;
}
