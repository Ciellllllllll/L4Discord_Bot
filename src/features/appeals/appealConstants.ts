import type { AppConfig } from "../../core/config.js";
import { resolveModLogChannelId } from "../../core/modLogChannel.js";
import { normalizeSnowflake } from "../../core/snowflake.js";

export const APPEAL_START_PREFIX = "appeal_start:";
export const APPEAL_SUBMIT_PREFIX = "appeal_submit:";
export const APPEAL_REASON_FIELD = "appeal_reason";

// appeal_rcv|{appealId}|{action} — UUID にコロンが含まれるため区切りは |

export const APPEAL_REVIEW_PREFIX = "appeal_rcv|";
export const APPEAL_REVIEW_THREAD_PREFIX = "appeal_rcvt|";

// 異議申し立ての審査用チャンネル。
// APPEAL_REVIEW_CHANNEL_ID → 共通の代替順（MOD_LOG_CHANNEL_ID → LOG_CHANNEL_ID → LOGGER_CHANNEL_ID）
// → MODMAIL_LOG_CHANNEL_ID の順に見る。
export function resolveAppealReviewChannelId(config: AppConfig): string | undefined {
  const review = normalizeSnowflake(config.APPEAL_REVIEW_CHANNEL_ID);
  if (review) {
    return review;
  }
  const common = resolveModLogChannelId(config);
  if (common) {
    return common;
  }
  return normalizeSnowflake(config.MODMAIL_LOG_CHANNEL_ID) ?? undefined;
}
