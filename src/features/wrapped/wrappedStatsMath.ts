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

export type ArchetypeInput = {
  totalMessages: number;
  totalVoiceSeconds: number;
  lateNightMessages: number;
  reactionsGiven: number;
  streamSeconds: number;
  topGameSeconds: number;
  aiQueryCount: number;
  typingAbandonedCount: number;
};

// 活動バランスからユーザー固有の年間タイプ診断を決定する。
export function determineArchetype(input: ArchetypeInput): { title: string; reason: string } {
  const voiceHours = input.totalVoiceSeconds / 3600;
  const lateNightRatio = input.totalMessages > 0 ? input.lateNightMessages / input.totalMessages : 0;

  if (input.totalMessages === 0 && input.totalVoiceSeconds === 0 && input.reactionsGiven === 0) {
    return {
      title: "静かなる観測者",
      reason: "まだ今年の活動記録が少ないようです。これから記録が増えていきます！",
    };
  }
  if (input.streamSeconds >= 3600 * 10) {
    return {
      title: "L4の配信隊長",
      reason: "画面共有でみんなに景色を届け続けたエンターテイナー！",
    };
  }
  if (voiceHours >= 50 && voiceHours * 30 > input.totalMessages) {
    return {
      title: lateNightRatio >= 0.3 ? "深夜のVC住人" : "VCの主",
      reason: "チャットより声で語る派。VCに欠かせない存在でした！",
    };
  }
  if (lateNightRatio >= 0.35 && input.totalMessages >= 50) {
    return {
      title: "真夜中の語り部",
      reason: "深夜0〜5時の発言率がとても高い夜型メンバーです。",
    };
  }
  if (input.reactionsGiven >= Math.max(100, input.totalMessages * 1.5)) {
    return {
      title: "リアクション職人",
      reason: "的確な絵文字でサーバーを盛り上げる名バイプレイヤー！",
    };
  }
  if (input.topGameSeconds >= 3600 * 30) {
    return {
      title: "ガチゲーマー",
      reason: "ゲームへの情熱がプレゼンス記録から溢れ出ています！",
    };
  }
  if (input.aiQueryCount >= 30) {
    return {
      title: "AIの相棒",
      reason: "BotのAI機能をとことん使いこなした探求者です。",
    };
  }
  if (input.typingAbandonedCount >= 50 && input.typingAbandonedCount > input.totalMessages * 0.4) {
    return {
      title: "熟考する詩人",
      reason: "入力しては消し、言葉を選び抜いてから発言する慎重派。",
    };
  }
  if (input.totalMessages >= 1000) {
    return {
      title: "L4のムードメーカー",
      reason: "圧倒的な発言量でサーバーの会話を牽引しました！",
    };
  }
  return {
    title: "バランス型レギュラー",
    reason: "チャットも交流もほどよく楽しむ、L4の安定メンバーです。",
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
