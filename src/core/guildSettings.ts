import type { Kysely } from "kysely";
import { nowIso } from "./db/nowIso.js";
import type { Database } from "./db/types.js";
import { SettingsCache } from "./settingsCache.js";

export type GuildSettingsData = {
  emoji_restricted_user_ids?: string[];
  ai_thinking_enabled?: boolean;
  ai_thinking_enabled_by_user?: Record<string, boolean>;
  appeal_instructions_url?: string;
  auto_reply_excluded_channel_ids?: string[];
  message_log_excluded_channel_ids?: string[];
  senryu_muted_channel_ids?: string[];
  member_leave_channel_id?: string;
  cold_keywords?: string[];
  keyword_replies?: Record<string, string>;
  gif_auto_reply?: {
    trigger_url: string;
    response_url: string;
  };
  panel_channels?: {
    admin_channel_id?: string;
    vc_channel_id?: string;
    modmail_channel_id?: string;
    /** @deprecated 代わりに vc_channel_id / modmail_channel_id を使用 */
    user_channel_id?: string;
  };
  [key: string]: unknown;
};

export const GUILD_SETTINGS_CACHE_TTL_MS = 30_000;

const guildSettingsCache = new SettingsCache<GuildSettingsData, Kysely<Database>>(
  GUILD_SETTINGS_CACHE_TTL_MS,
);

export async function getGuildSettingsData(
  db: Kysely<Database>,
  guildId: string,
  now: () => number = Date.now,
): Promise<GuildSettingsData> {
  return guildSettingsCache.get(
    db,
    guildId,
    async () => {
      const row = await db
        .selectFrom("guild_settings")
        .selectAll()
        .where("guild_id", "=", guildId)
        .executeTakeFirst();
      return parseSettingsObject(row?.data) as GuildSettingsData;
    },
    now,
  );
}

function invalidateGuildSettingsCache(db: Kysely<Database>, guildId: string): void {
  guildSettingsCache.invalidate(db, guildId);
}

function parseSettingsObject(value: unknown): Record<string, unknown> {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      return {};
    }
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

// guild_settings の現在値からパッチを作り、最新の行へ保存する。
// computePatch は revision が競合するたびに最新の行を読んで呼び直すので、引数を変更せず、
// 副作用を持たない純粋な関数にすること。保存した設定を返す。
export async function updateGuildSettingsData(
  db: Kysely<Database>,
  guildId: string,
  computePatch: (current: Readonly<GuildSettingsData>) => Partial<GuildSettingsData>,
): Promise<GuildSettingsData> {
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    // キャッシュではなく DB の最新行を読み、現在値に依存する更新の計算に使う。
    const existing = await db
      .selectFrom("guild_settings")
      .select(["data", "revision"])
      .where("guild_id", "=", guildId)
      .executeTakeFirst();
    const current = parseSettingsObject(existing?.data) as GuildSettingsData;
    const next = { ...current, ...computePatch(current) };
    const now = nowIso();
    if (!existing) {
      const inserted = await db
        .insertInto("guild_settings")
        .values({
          guild_id: guildId,
          data: JSON.stringify(next) as unknown as Record<string, unknown>,
          updated_at: now,
          revision: 1,
        })
        .onConflict((oc) => oc.column("guild_id").doNothing())
        .executeTakeFirst();
      if (Number(inserted.numInsertedOrUpdatedRows ?? 0) === 1) {
        invalidateGuildSettingsCache(db, guildId);
        return next;
      }
      continue;
    }
    const updated = await db
      .updateTable("guild_settings")
      .set({
        data: JSON.stringify(next) as unknown as Record<string, unknown>,
        updated_at: now,
        revision: existing.revision + 1,
      })
      .where("guild_id", "=", guildId)
      .where("revision", "=", existing.revision)
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows ?? 0) === 1) {
      invalidateGuildSettingsCache(db, guildId);
      return next;
    }
  }
  throw new Error(`guild settings concurrent update retry exhausted for guild ${guildId}`);
}

// 現在の値に依存しない固定の値を保存する。現在値から計算する更新は updateGuildSettingsData を使う。
export async function upsertGuildSettingsData(
  db: Kysely<Database>,
  guildId: string,
  patch: Partial<GuildSettingsData>,
): Promise<void> {
  await updateGuildSettingsData(db, guildId, () => patch);
}
