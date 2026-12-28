// 川柳検出をスキップするチャンネル（権限不足時の自動ミュート等）

import type { Kysely } from "kysely";
import { updateGuildSettingsData } from "../../core/guildSettings.js";
import type { Database } from "../../core/db/types.js";

const mutedChannelIds = new Set<string>();

export function muteChannelForSenryu(channelId: string): void {
  mutedChannelIds.add(channelId);
}

export function isChannelMutedForSenryu(channelId: string): boolean {
  return mutedChannelIds.has(channelId);
}

function normalizeChannelIds(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map((value) => String(value ?? "").trim()).filter((value) => /^\d+$/.test(value)))];
}

export function isChannelMutedBySettings(channelId: string, mutedChannelIdsFromSettings: unknown): boolean {
  return normalizeChannelIds(mutedChannelIdsFromSettings).includes(channelId);
}

export async function muteChannelForSenryuPersisted(
  db: Kysely<Database>,
  guildId: string,
  channelId: string,
): Promise<string[]> {
  muteChannelForSenryu(channelId);
  const saved = await updateGuildSettingsData(db, guildId, (current) => {
    const ids = new Set(normalizeChannelIds(current.senryu_muted_channel_ids));
    ids.add(channelId);
    return { senryu_muted_channel_ids: [...ids] };
  });
  return normalizeChannelIds(saved.senryu_muted_channel_ids);
}
