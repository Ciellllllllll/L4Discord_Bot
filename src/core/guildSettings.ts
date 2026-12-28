import type { Kysely } from "kysely";
import { nowIso } from "./db/nowIso.js";
import type { Database } from "./db/types.js";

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

type GuildSettingsCacheEntry = {
  value: GuildSettingsData;
  expiresAt: number;
};

// Kysely インスタンスごとにキャッシュを分け、テストや複数 DB 間で混ざらないようにする。
type GuildSettingsCacheState = {
  entries: Map<string, GuildSettingsCacheEntry>;
  inFlight: Map<string, Promise<GuildSettingsData>>;
  generations: Map<string, number>;
};

const guildSettingsCacheStates = new WeakMap<Kysely<Database>, GuildSettingsCacheState>();

function getGuildSettingsCacheState(db: Kysely<Database>): GuildSettingsCacheState {
  let state = guildSettingsCacheStates.get(db);
  if (!state) {
    state = {
      entries: new Map(),
      inFlight: new Map(),
      generations: new Map(),
    };
    guildSettingsCacheStates.set(db, state);
  }
  return state;
}

export async function getGuildSettingsData(
  db: Kysely<Database>,
  guildId: string,
  now: () => number = Date.now,
): Promise<GuildSettingsData> {
  // キャッシュまたは進行中の読み取りを再利用し、なければ DB 読み取りを開始する。
  const state = getGuildSettingsCacheState(db);
  const cached = state.entries.get(guildId);
  if (cached) {
    if (cached.expiresAt > now()) {
      return cached.value;
    }
    state.entries.delete(guildId);
  }

  const pending = state.inFlight.get(guildId);
  if (pending) {
    return pending;
  }

  const startGeneration = state.generations.get(guildId) ?? 0;
  const load = Promise.resolve().then(async () => {
    const row = await db
      .selectFrom("guild_settings")
      .selectAll()
      .where("guild_id", "=", guildId)
      .executeTakeFirst();
    const value = deepFreeze(parseSettingsObject(row?.data)) as GuildSettingsData;
    // 読み取り中に書き込みで世代が進んだ場合は、古い結果をキャッシュへ戻さない。
    if ((state.generations.get(guildId) ?? 0) === startGeneration) {
      state.entries.set(guildId, {
        value,
        expiresAt: now() + GUILD_SETTINGS_CACHE_TTL_MS,
      });
    }
    return value;
  });
  const clearInFlight = (): void => {
    if (state.inFlight.get(guildId) === load) {
      state.inFlight.delete(guildId);
    }
  };
  state.inFlight.set(guildId, load);
  // 成功時も失敗時も、この読み取り自身が登録した in-flight だけを片付ける。
  load.then(clearInFlight, clearInFlight);
  return load;
}

// キャッシュに渡す値は共有されるため、ネストした配列やオブジェクトまで凍結する。
function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child);
  }
  return Object.freeze(value);
}

function invalidateGuildSettingsCache(db: Kysely<Database>, guildId: string): void {
  const state = guildSettingsCacheStates.get(db);
  if (!state) {
    return;
  }
  // 書き込み前から進行中の読み取りが古い結果をキャッシュしないよう世代を進める。
  state.generations.set(guildId, (state.generations.get(guildId) ?? 0) + 1);
  state.entries.delete(guildId);
  state.inFlight.delete(guildId);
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
