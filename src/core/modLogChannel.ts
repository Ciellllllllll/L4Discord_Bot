import type { AppConfig } from "./config.js";
import { normalizeSnowflake } from "./snowflake.js";

type ModLogChannelConfig = Pick<
  AppConfig,
  "MOD_LOG_CHANNEL_ID" | "LOG_CHANNEL_ID" | "LOGGER_CHANNEL_ID"
>;

// 各機能が使うモデレーションログ系チャンネルの共通の代替順。
// MOD_LOG_CHANNEL_ID → LOG_CHANNEL_ID → LOGGER_CHANNEL_ID の順に見て、最初の有効な ID を返す。
// 空文字や数字以外の値は未設定として次へ進む。機能専用の変数は、各機能でこの前後に置く。
export function resolveModLogChannelId(config: ModLogChannelConfig): string {
  return (
    normalizeSnowflake(config.MOD_LOG_CHANNEL_ID) ||
    normalizeSnowflake(config.LOG_CHANNEL_ID) ||
    normalizeSnowflake(config.LOGGER_CHANNEL_ID) ||
    ""
  );
}
