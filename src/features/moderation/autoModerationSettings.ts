import type { Kysely } from "kysely";
import type { CoreDeps } from "../../core/deps.js";
import { nowIso } from "../../core/db/nowIso.js";
import type { AutomoderationDatabase } from "../../core/db/types.js";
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

type AutoModSettingsCacheEntry = {
  value: AutoModSettings;
  expiresAt: number;
};

// Kysely インスタンスごとにキャッシュを分け、テストや複数 DB 間で混ざらないようにする。
type AutoModSettingsCacheState = {
  entries: Map<string, AutoModSettingsCacheEntry>;
  inFlight: Map<string, Promise<AutoModSettings>>;
  generations: Map<string, number>;
};

const autoModSettingsCacheStates = new WeakMap<
  Kysely<AutomoderationDatabase>,
  AutoModSettingsCacheState
>();

function getAutoModSettingsCacheState(
  automodDb: Kysely<AutomoderationDatabase>,
): AutoModSettingsCacheState {
  let state = autoModSettingsCacheStates.get(automodDb);
  if (!state) {
    state = {
      entries: new Map(),
      inFlight: new Map(),
      generations: new Map(),
    };
    autoModSettingsCacheStates.set(automodDb, state);
  }
  return state;
}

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

export function invalidateAutoModSettingsCache(
  automodDb: Kysely<AutomoderationDatabase>,
  guildId: string,
): void {
  const state = getAutoModSettingsCacheState(automodDb);
  // 書き込み前から進行中の読み取りが古い結果をキャッシュしないよう世代を進める。
  state.generations.set(guildId, (state.generations.get(guildId) ?? 0) + 1);
  state.entries.delete(guildId);
  state.inFlight.delete(guildId);
}

export async function getMergedAutoModSettings(
  ctx: Pick<CoreDeps, "config" | "automodDb">,
  guildId: string,
  now: () => number = Date.now,
): Promise<AutoModSettings> {
  // キャッシュまたは進行中の読み取りを再利用し、なければ DB 読み取りを開始する。
  const state = getAutoModSettingsCacheState(ctx.automodDb);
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
    const value = deepFreeze(await readMergedAutoModSettings(ctx, guildId));
    // 読み取り中に書き込みで世代が進んだ場合は、古い結果をキャッシュへ戻さない。
    if ((state.generations.get(guildId) ?? 0) === startGeneration) {
      state.entries.set(guildId, {
        value,
        expiresAt: now() + AUTOMOD_SETTINGS_CACHE_TTL_MS,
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
      updated_at: nowIso() as unknown as Date,
    })
    .onConflict((oc) =>
      oc.column("guild_id").doUpdateSet({
        data: JSON.stringify(next) as unknown as Record<string, unknown>,
        updated_at: nowIso() as unknown as Date,
      }),
    )
    .execute();

  invalidateAutoModSettingsCache(ctx.automodDb, guildId);
  return next;
}
