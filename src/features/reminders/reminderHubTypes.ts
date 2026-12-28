import { zonedWallTimeToUtcMs } from "../../core/vcRankingPeriod.js";
import { getCustomIdSuffix } from "../../core/parseCustomId.js";

// DiscordBotv2 remindersystem.js の編集モーダル customId 接頭辞

export const EDIT_MODAL_PREFIX = "rem_manage_edit_modal";
export const DISCORD_CUSTOM_ID_MAX = 100;

export function buildEditModalCustomId(rowId: string, fireAtIso: string): string | null {
  const parsedMs = Date.parse(fireAtIso);
  // fire_at がパースできない旧データ等では番兵値 0 を使い、編集モーダルを開けるようにする。
  const fireAtMs = Number.isFinite(parsedMs) && parsedMs >= 0 ? parsedMs : 0;
  const withFireAt = `${EDIT_MODAL_PREFIX}:${rowId}:${fireAtMs}`;
  // rowId は UUID (36文字) のため通常は 72 文字前後で DISCORD_CUSTOM_ID_MAX (100文字) を超えない。
  // 万が一超える場合も fire_at なしの旧形式へフォールバックせず null を返す。
  if (withFireAt.length > DISCORD_CUSTOM_ID_MAX) {
    return null;
  }
  return withFireAt;
}

export function parseEditModalCustomId(
  customId: string,
): { rowId: string; modalFireAtMs: number | null } | null {
  const prefix = `${EDIT_MODAL_PREFIX}:`;
  const suffix = getCustomIdSuffix(customId, prefix);
  if (!suffix) {
    return null;
  }
  const lastColon = suffix.lastIndexOf(":");
  if (lastColon > 0) {
    const maybeMs = suffix.slice(lastColon + 1);
    if (/^\d+$/.test(maybeMs)) {
      const parsedMs = Number(maybeMs);
      if (Number.isSafeInteger(parsedMs)) {
        return { rowId: suffix.slice(0, lastColon), modalFireAtMs: parsedMs };
      }
    }
  }
  return { rowId: suffix, modalFireAtMs: null };
}

// モーダル入力の繰り返し欄（`10m` 形式）

export const RECURRENCE_INPUT_MAX = 20;

// 繰り返し間隔の上限（10年）。大きすぎると次回日時を計算できず、同じ内容が投稿され続ける。
const RECURRENCE_MAX_SEC = 3650 * 86400;

// 期限の上限。西暦10000年以降は ISO 文字列が "+" で始まり、DB の文字列比較で過去と判定される。
const DUE_MAX_MS = Date.UTC(9999, 0, 1);

// 時差表記のない日時・日付入力を解釈する際の既定タイムゾーン。
const DEFAULT_REMINDER_TIME_ZONE = "Asia/Tokyo";

// 時差表記のない日時・日付（例: 2026-03-20 09:00, 2026-03-20T09:00:30, 2026-03-20）。
const WALL_TIME_RE =
  /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/;

// 時差表記のある ISO 日時（例: 2026-03-20T09:00:00+09:00, 2026-03-20T00:00:00.000Z）。
const ZONED_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

export type ReminderEvType = "reminder" | "todo" | "notice";

export const EVENT_META: Record<
  ReminderEvType,
  { label: string; color: number; createLabel: string }
> = {
  reminder: { label: "リマインダー", color: 0x1abc9c, createLabel: "リマインダー作成" },
  todo: { label: "TODO", color: 0x3498db, createLabel: "TODO作成" },
  notice: { label: "運営お知らせ", color: 0xe67e22, createLabel: "運営お知らせ作成" },
};

export const EVENT_TYPES = Object.keys(EVENT_META) as ReminderEvType[];

export type ReminderStoredData = {
  ev_type: ReminderEvType;
  title: string;
  recurrence?: { interval_sec: number } | null;
};

export function normalizeEventType(kind: string): ReminderEvType {
  return EVENT_TYPES.includes(kind as ReminderEvType) ? (kind as ReminderEvType) : "reminder";
}

export function nowIso(): string {
  return new Date().toISOString();
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year
    && check.getUTCMonth() === month - 1
    && check.getUTCDate() === day
  );
}

export function parseDueAt(text: string): Date | null {
  const raw = String(text || "").trim();
  if (!raw) return null;

  const rel = /^\+(\d+)([smhd])$/i.exec(raw);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mul = unit === "s" ? 1000 : unit === "m" ? 60000 : unit === "h" ? 3600000 : 86400000;
    const dueMs = Date.now() + n * mul;
    return dueMs < DUE_MAX_MS ? new Date(dueMs) : null;
  }

  // 時差表記のない日時・日付は、実行環境のタイムゾーンに依存せず日本時間として解釈する。
  const wall = WALL_TIME_RE.exec(raw);
  if (wall) {
    const year = Number(wall[1]);
    const month = Number(wall[2]);
    const day = Number(wall[3]);
    const hour = wall[4] !== undefined ? Number(wall[4]) : 0;
    const minute = wall[5] !== undefined ? Number(wall[5]) : 0;
    const second = wall[6] !== undefined ? Number(wall[6]) : 0;
    const millisecond = wall[7] !== undefined ? Number(wall[7].padEnd(3, "0")) : 0;
    if (
      !isValidCalendarDate(year, month, day)
      || hour > 23
      || minute > 59
      || second > 59
    ) {
      return null;
    }
    const utcMs = zonedWallTimeToUtcMs(
      DEFAULT_REMINDER_TIME_ZONE,
      year,
      month,
      day,
      hour,
      minute,
      second,
    );
    if (utcMs === null) {
      return null;
    }
    const dueMs = utcMs + millisecond;
    return dueMs < DUE_MAX_MS ? new Date(dueMs) : null;
  }

  // 時差表記のある ISO 日時も、存在しない日付（2月30日など）の繰り上がりを防ぐ。
  const zoned = ZONED_ISO_RE.exec(raw);
  if (zoned) {
    const year = Number(zoned[1]);
    const month = Number(zoned[2]);
    const day = Number(zoned[3]);
    const hour = Number(zoned[4]);
    const minute = Number(zoned[5]);
    const second = zoned[6] !== undefined ? Number(zoned[6]) : 0;
    if (
      !isValidCalendarDate(year, month, day)
      || hour > 23
      || minute > 59
      || second > 59
    ) {
      return null;
    }
  }

  // 解釈できない日付は NaN になり、この比較で除かれる。
  const d = new Date(raw);
  return d.getTime() < DUE_MAX_MS ? d : null;
}

export function parseRecurrence(text: string): { interval_sec: number } | null {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const rel = /^(\d+)([smhd])$/i.exec(raw);
  if (!rel) return null;
  const n = Number(rel[1]);
  const unit = rel[2].toLowerCase();
  const sec = unit === "s" ? n : unit === "m" ? n * 60 : unit === "h" ? n * 3600 : n * 86400;
  if (sec > RECURRENCE_MAX_SEC) {
    return null;
  }
  return { interval_sec: sec };
}

export function parseRecurrenceInput(text: string): { valid: boolean; value: { interval_sec: number } | null; raw: string } {
  const raw = String(text || "").trim();
  if (!raw) return { valid: true, value: null, raw: "" };
  const parsed = parseRecurrence(raw);
  if (!parsed) return { valid: false, value: null, raw };
  return { valid: true, value: parsed, raw };
}

export function parseRecurrenceJson(recurrenceJson: string | null | undefined): { interval_sec: number } | null {
  if (!recurrenceJson) return null;
  try {
    const parsed = JSON.parse(recurrenceJson) as unknown;
    if (parsed && typeof parsed === "object" && parsed !== null && "interval_sec" in parsed) {
      const sec = Number((parsed as { interval_sec: unknown }).interval_sec);
      if (Number.isFinite(sec) && sec > 0) return { interval_sec: sec };
    }
  } catch {
    return null;
  }
  return null;
}

export function recurrenceToInput(recurrenceJson: string | null | undefined): string {
  const recurrence = parseRecurrenceJson(recurrenceJson);
  if (!recurrence) return "";
  const sec = Number(recurrence.interval_sec);
  if (!Number.isFinite(sec) || sec <= 0) return "";
  if (sec % 86400 === 0) return `${sec / 86400}d`;
  if (sec % 3600 === 0) return `${sec / 3600}h`;
  if (sec % 60 === 0) return `${sec / 60}m`;
  return `${sec}s`;
}

export function dueToInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString();
}

export function formatDue(iso: string): string {
  const t = Math.floor(new Date(iso).getTime() / 1000);
  if (!Number.isFinite(t) || t <= 0) return "不明";
  return `<t:${t}:F>`;
}

export function formatRecurrenceLabel(recurrenceJson: string | null | undefined): string {
  const recurrence = parseRecurrenceJson(recurrenceJson);
  if (!recurrence) return "なし";
  return recurrenceToInput(recurrenceJson) || "あり";
}

export function cut(text: string, max: number): string {
  const value = String(text || "");
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}
