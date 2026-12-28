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

// 保存済みの内容に今回の変更だけを重ね、既定値は読み込み時に足す。
// revision が競合したら保存済みの内容を読み直して再試行する。
export async function updateAutoModSettings(
  ctx: Pick<CoreDeps, "config" | "automodDb">,
  guildId: string,
  patch: Partial<AutoModSettings>,
): Promise<AutoModSettings> {
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    // キャッシュではなく DB の保存済み内容だけを読み、既定値を混ぜずに今回の変更を重ねる。
    const existing = await ctx.automodDb
      .selectFrom("automod_guild_settings")
      .select(["data", "revision"])
      .where("guild_id", "=", guildId)
      .executeTakeFirst();
    const stored = existing ? parseRowData(existing.data) : {};
    const nextStored = { ...stored, ...patch };
    const data = JSON.stringify(nextStored) as unknown as Record<string, unknown>;
    const updatedAt = nowIso();
    if (!existing) {
      const inserted = await ctx.automodDb
        .insertInto("automod_guild_settings")
        .values({
          guild_id: guildId,
          data,
          updated_at: updatedAt,
          revision: 1,
        })
        .onConflict((oc) => oc.column("guild_id").doNothing())
        .executeTakeFirst();
      if (Number(inserted.numInsertedOrUpdatedRows ?? 0) === 1) {
        invalidateAutoModSettingsCache(ctx.automodDb, guildId);
        return {
          ...getDefaultAutoModSettings(ctx),
          ...normalizeStored(nextStored),
        };
      }
      continue;
    }
    const updated = await ctx.automodDb
      .updateTable("automod_guild_settings")
      .set({
        data,
        updated_at: updatedAt,
        revision: existing.revision + 1,
      })
      .where("guild_id", "=", guildId)
      .where("revision", "=", existing.revision)
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows ?? 0) === 1) {
      invalidateAutoModSettingsCache(ctx.automodDb, guildId);
      return {
        ...getDefaultAutoModSettings(ctx),
        ...normalizeStored(nextStored),
      };
    }
  }
  throw new Error(`automod settings concurrent update retry exhausted for guild ${guildId}`);
}
