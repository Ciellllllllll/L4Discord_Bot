import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

// 環境変数の解釈と BOT_PROFILE の上書き。

// 未設定・空は true（DiscordBOTv2 / AI_Query 互換）

export function envFlagTrueByDefault(v: unknown): boolean {
  if (v === undefined || v === null || v === "") return true;
  return !["0", "false", "off", "no"].includes(String(v).toLowerCase());
}

// 未設定・空は false

export function envFlagFalseByDefault(v: unknown): boolean {
  if (v === undefined || v === null || v === "") return false;
  return ["1", "true", "on", "yes"].includes(String(v).toLowerCase());
}

// 空は「既定に任せる」。1/true/on/yes で ON、0/false/off/no で OFF

export function envOptionalLogDebug(v: unknown): boolean | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const s = String(v).toLowerCase();
  if (["0", "false", "off", "no"].includes(s)) return false;
  if (["1", "true", "on", "yes"].includes(s)) return true;
  return undefined;
}

export function envOptionalStringWithoutAssignment(key: string): (v: unknown) => string | undefined {
  return (v: unknown) => {
    if (v === "" || v === undefined || v === null) return undefined;
    const trimmed = String(v).trim();
    const prefix = `${key}=`;
    const value = trimmed.toUpperCase().startsWith(prefix) ? trimmed.slice(prefix.length).trim() : trimmed;
    return value || undefined;
  };
}

// 相対パスを package.json があるディレクトリ基準の絶対パスに解決する（cwd ずれ対策）

export function findPackageJsonDir(fromFile: string): string {
  let dir = dirname(fromFile);
  for (;;) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return dirname(fromFile);
    dir = parent;
  }
}

export function assertValidIanaTimeZone(tz: string): void {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz }).format();
  } catch {
    throw new Error(`Invalid VC_TIME_RANKING_TIMEZONE: ${tz}`);
  }
}

export const botProfiles = ["production", "debug"] as const;
export type BotProfile = (typeof botProfiles)[number];

function resolveBotProfile(env: NodeJS.ProcessEnv): BotProfile {
  if (botProfiles.includes(env.BOT_PROFILE as BotProfile)) return env.BOT_PROFILE as BotProfile;
  throw new Error(`Invalid BOT_PROFILE: ${String(env.BOT_PROFILE)}. Use "production" or "debug".`);
}

function profilePrefix(profile: BotProfile): "PRODUCTION" | "DEBUG" {
  return profile === "production" ? "PRODUCTION" : "DEBUG";
}

function profileDataDefaults(profile: BotProfile): Record<string, string> {
  const base = `data/${profile}`;
  return {
    MESSAGE_ATTACHMENT_FILES_DIR: `${base}/message_log_attachments`,
    USER_PROMPT_DIR: `${base}/AI/prompt/user`,
    COLD_LAUGH_STORE_PATH: `${base}/server/json/cold_laugh_counts.json`,
    ADHD_VIDEO_FILES_DIR: `${base}/adhd-videos`,
  };
}

const DEFAULT_POSTGRES_PORT = "5432";

type DatabaseTarget = {
  host: string;
  port: string;
  databaseName: string;
};

// 接続先の比較に使うホスト・ポート・DB 名だけを取り出す。解析できない値は null を返し、比較をあきらめる。
function parseDatabaseTarget(rawUrl: string | undefined): DatabaseTarget | null {
  if (rawUrl === undefined) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (trimmed === "") {
    return null;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  let host = url.hostname.toLowerCase();
  if (host === "localhost") {
    host = "127.0.0.1";
  }
  return {
    host,
    port: url.port === "" ? DEFAULT_POSTGRES_PORT : url.port,
    databaseName: url.pathname.startsWith("/") ? url.pathname.slice(1) : url.pathname,
  };
}

// BOT_PROFILE=debug が本番と同じ DB を向いたまま起動しないよう、接続処理より前に止める。
// 同じ値でもユーザー名・パスワード・クエリの違いは無視し、localhost と 127.0.0.1、ポート省略と 5432 は同じとみなす。
function assertDebugDatabaseIsNotProduction(env: NodeJS.ProcessEnv): void {
  const debugTarget = parseDatabaseTarget(env.DATABASE_URL);
  const productionTarget = parseDatabaseTarget(env.PRODUCTION_DATABASE_URL);
  if (debugTarget === null || productionTarget === null) {
    return;
  }
  const isSameDatabase =
    debugTarget.host === productionTarget.host &&
    debugTarget.port === productionTarget.port &&
    debugTarget.databaseName === productionTarget.databaseName;
  if (!isSameDatabase) {
    return;
  }
  throw new Error(
    "BOT_PROFILE=debug で使う DATABASE_URL が PRODUCTION_DATABASE_URL と同じデータベースを指しています。" +
      "本番のデータベースへ接続しないよう起動を止めました。DEBUG_DATABASE_URL にデバッグ用のデータベースを設定してください。",
  );
}

export function applyProfileOverrides(
  env: NodeJS.ProcessEnv,
  overridableKeys: readonly string[],
  warn: (message: string) => void = (message) => console.warn(message),
): NodeJS.ProcessEnv {
  const profile = resolveBotProfile(env);
  const prefix = profilePrefix(profile);
  const next: NodeJS.ProcessEnv = {
    ...profileDataDefaults(profile),
    ...env,
    BOT_PROFILE: profile,
  };

  const knownPrefixedKeys = new Set(overridableKeys.map((key) => `${prefix}_${key}`));
  for (const prefixedKey of Object.keys(env)) {
    if (!prefixedKey.startsWith(`${prefix}_`)) {
      continue;
    }
    if (knownPrefixedKeys.has(prefixedKey) || env[prefixedKey] === undefined) {
      continue;
    }
    // 値は秘密情報を含みうるので出さず、無視した変数名だけを知らせる。
    warn(`Unknown profile environment variable is ignored: ${prefixedKey}`);
  }

  for (const key of overridableKeys) {
    const prefixedKey = `${prefix}_${key}`;
    const value = env[prefixedKey];
    if (value !== undefined) {
      next[key] = value;
    }
  }

  if (profile === "debug") {
    assertDebugDatabaseIsNotProduction(next);
  }

  return next;
}
