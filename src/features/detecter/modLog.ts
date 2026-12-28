import type { AppConfig } from "../../core/config.js";
import { resolveModLogChannelId as resolveCommonModLogChannelId } from "../../core/modLogChannel.js";
import { normalizeSnowflake } from "../../core/snowflake.js";

// Detecter がモデレーターへ「理由入力」ボタン付きメッセージを送るチャンネル（新規メッセージ＝ログ末尾に相当）。
// 共通の代替順（MOD_LOG_CHANNEL_ID → LOG_CHANNEL_ID → LOGGER_CHANNEL_ID）に従い、
// すべて未設定なら DETECTER_FALLBACK_CHANNEL_ID を見る。

export function resolveModLogChannelId(config: AppConfig): string {
  return (
    resolveCommonModLogChannelId(config) ||
    normalizeSnowflake(config.DETECTER_FALLBACK_CHANNEL_ID) ||
    ""
  );
}
