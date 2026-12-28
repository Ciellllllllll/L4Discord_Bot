import type { AppConfig } from "../../core/config.js";
import { resolveModLogChannelId } from "../../core/modLogChannel.js";
import { normalizeSnowflake } from "../../core/snowflake.js";

// Modmail スタッフ用スレッドの親チャンネル。
// MOD_LOG_CHANNEL_ID → MODMAIL_LOG_CHANNEL_ID → 共通の代替順（LOG_CHANNEL_ID → LOGGER_CHANNEL_ID）の順に見る。
// MODMAIL_LOG_CHANNEL_ID を共通の代替順より前に置くのは、従来の優先位置と DiscordBOTv2 互換を保つため。

export function resolveModmailParentChannelId(config: AppConfig): string | undefined {
  const preferred =
    normalizeSnowflake(config.MOD_LOG_CHANNEL_ID) ||
    normalizeSnowflake(config.MODMAIL_LOG_CHANNEL_ID);
  if (preferred) {
    return preferred;
  }
  return resolveModLogChannelId(config) || undefined;
}
