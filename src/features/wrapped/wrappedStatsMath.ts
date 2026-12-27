const MS_PER_DAY = 24 * 60 * 60 * 1000;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

export type YearIntervalSlice = {
  year: number;
  startedAt: Date;
  endedAt: Date;
  durationSec: number;
};

// 年をまたぐセッションを JST の 1月1日 00:00:00 境界で年ごとに分割する。
export function splitIntervalByJstYear(startedAt: Date, endedAt: Date): YearIntervalSlice[] {
  const startMs = startedAt.getTime();
  const endMs = endedAt.getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return [];
  }

  const slices: YearIntervalSlice[] = [];
  let cursorMs = startMs;

  while (cursorMs < endMs) {
    const jstYear = new Date(cursorMs + JST_OFFSET_MS).getUTCFullYear();
    const nextYearStartUtcMs = Date.UTC(jstYear + 1, 0, 1, 0, 0, 0) - JST_OFFSET_MS;
    const sliceEndMs = Math.min(endMs, nextYearStartUtcMs);
    const durationSec = Math.floor((sliceEndMs - cursorMs) / 1000);
    if (durationSec > 0) {
      slices.push({
        year: jstYear,
        startedAt: new Date(cursorMs),
        endedAt: new Date(sliceEndMs),
        durationSec,
      });
    }
    cursorMs = sliceEndMs;
  }

  return slices;
}

export type StreakMetrics = {
  activeDays: number;
  longestStreakDays: number;
  longestSilenceDays: number;
};

// YYYY-MM-DD の活動日一覧から活動日数・最長連続日数・最長無言日数を算出する。
export function computeDateStreaks(dateStrings: readonly string[]): StreakMetrics {
  const uniqueDates = [...new Set(dateStrings.filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(value)))].sort();
  if (uniqueDates.length === 0) {
    return {
      activeDays: 0,
      longestStreakDays: 0,
      longestSilenceDays: 0,
    };
  }

  let longestStreakDays = 1;
  let currentStreak = 1;
  let longestSilenceDays = 0;

  for (let i = 1; i < uniqueDates.length; i += 1) {
    const prevMs = Date.parse(`${uniqueDates[i - 1]}T00:00:00Z`);
    const currMs = Date.parse(`${uniqueDates[i]}T00:00:00Z`);
    const diffDays = Math.round((currMs - prevMs) / MS_PER_DAY);

    if (diffDays === 1) {
      currentStreak += 1;
      if (currentStreak > longestStreakDays) {
        longestStreakDays = currentStreak;
      }
    } else if (diffDays > 1) {
      currentStreak = 1;
      const gapDays = diffDays - 1;
      if (gapDays > longestSilenceDays) {
        longestSilenceDays = gapDays;
      }
    }
  }

  return {
    activeDays: uniqueDates.length,
    longestStreakDays,
    longestSilenceDays,
  };
}

// 絵文字キー（custom:id:name / unicode:😀）を Discord 表示用文字列へ変換する。
export function formatEmojiKey(emojiKey: string): string {
  if (emojiKey.startsWith("custom:")) {
    const parts = emojiKey.split(":");
    const id = parts[1] ?? "";
    const name = parts[2] ?? "emoji";
    if (/^\d+$/.test(id)) {
      return `<:${name}:${id}>`;
    }
    return `:${name}:`;
  }
  if (emojiKey.startsWith("unicode:")) {
    return emojiKey.slice("unicode:".length);
  }
  return emojiKey;
}

// 秒数を「◯時間◯分」または「◯分◯秒」に整形する。
export function formatDurationJa(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  if (hours > 0) {
    return `${hours.toLocaleString("ja-JP")}時間${minutes}分`;
  }
  if (minutes > 0) {
    return `${minutes}分${seconds}秒`;
  }
  return `${seconds}秒`;
}

// バイト数を KB / MB / GB へ整形する。
export function formatBytesJa(totalBytes: number): string {
  const safe = Math.max(0, totalBytes);
  if (safe >= 1024 * 1024 * 1024) {
    return `${(safe / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (safe >= 1024 * 1024) {
    return `${(safe / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (safe >= 1024) {
    return `${(safe / 1024).toFixed(1)} KB`;
  }
  return `${safe} B`;
}
