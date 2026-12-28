import type {
  PacchiChannelSettings,
  PacchiRate,
  PacchiSettings,
} from "./pacchiTypes.js";

export type PgSettingsRow = {
  guild_id: string;
  enabled: boolean | number;
  default_talk_enabled: boolean | number;
  default_learn_enabled: boolean | number;
  speak_rate: PacchiRate;
  cooldown_seconds: number | string;
  last_spoke_at: string | null;
  last_learned_at: string | null;
};

export type PgChannelRow = {
  guild_id: string;
  channel_id: string;
  talk_enabled: boolean | number;
  learn_enabled: boolean | number;
};

export const bool = (value: unknown): boolean => value === true || value === 1 || value === "1" || value === "t";

export function toSettings(row: PgSettingsRow): PacchiSettings {
  return {
    guildId: row.guild_id,
    enabled: bool(row.enabled),
    defaultTalkEnabled: bool(row.default_talk_enabled),
    defaultLearnEnabled: bool(row.default_learn_enabled),
    speakRate: row.speak_rate,
    cooldownSeconds: Number(row.cooldown_seconds),
    lastSpokeAt: row.last_spoke_at,
    lastLearnedAt: row.last_learned_at,
  };
}

export function toChannel(row: PgChannelRow): PacchiChannelSettings {
  return {
    guildId: row.guild_id,
    channelId: row.channel_id,
    talkEnabled: bool(row.talk_enabled),
    learnEnabled: bool(row.learn_enabled),
  };
}
