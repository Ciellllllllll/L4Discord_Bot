import type { PacchiRate } from "./pacchiTypes.js";
import { sanitizeForReply } from "./pacchiFilters.js";
import { BASE_REPLIES } from "./pacchiReplyData.js";
import { WORD_REPLIES } from "./pacchiWordReplies.js";

export const RATE_CONFIG: Record<PacchiRate, { cooldownSeconds: number }> = {
  silent: { cooldownSeconds: 60 },
  low: { cooldownSeconds: 120 },
  normal: { cooldownSeconds: 60 },
  high: { cooldownSeconds: 30 },
  unlimited: { cooldownSeconds: 0 },
};


export function pick<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)]!;
}

export function buildPacchiReply(word: string | null, preferWord = false): string {
  const safe = word ? sanitizeForReply(word) : null;
  if (safe && (preferWord || Math.random() < 0.45)) {
    return pick(WORD_REPLIES).replace("{word}", safe);
  }
  return pick(BASE_REPLIES);
}

export function appendRandomEmojiAtEnd(content: string, emoji: string | null): string {
  if (!emoji || Math.random() >= 0.35) return content;
  return `${content.trimEnd()} ${emoji}`;
}

export function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}時間${m}分`;
  if (m > 0) return `${m}分${s}秒`;
  return `${s}秒`;
}

export function janken(userHand: string): string {
  const hands = ["グー", "チョキ", "パー"] as const;
  const bot = pick(hands);
  if (bot === userHand) return `ぱっちぃは${bot}。あいこ`;
  const win =
    (bot === "グー" && userHand === "チョキ") ||
    (bot === "チョキ" && userHand === "パー") ||
    (bot === "パー" && userHand === "グー");
  return `ぱっちぃは${bot}。${win ? "ぱっちぃの勝ち" : "ぱっちぃの負け"}`;
}
