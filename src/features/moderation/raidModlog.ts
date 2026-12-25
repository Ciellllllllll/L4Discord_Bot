import type { CoreDeps } from "../../core/deps.js";
import { getMergedAutoModSettings } from "./autoModerationSettings.js";

const DISCORD_MESSAGE_MAX_LENGTH = 2_000;
const KICK_BATCH_FLUSH_INTERVAL_MS = 5_000;

export type RaidModlogDeps = Pick<CoreDeps, "config" | "automodDb" | "client" | "log">;

type KickBatchState = {
  ctx: RaidModlogDeps;
  entries: string[];
  timer: NodeJS.Timeout | null;
};

const kickBatches = new Map<string, KickBatchState>();

// ヘッダーと行一覧を、Discord の文字数上限以内に収まる複数のメッセージへ分割する。
export function splitModlogLines(
  header: string,
  lines: readonly string[],
  maxLength = DISCORD_MESSAGE_MAX_LENGTH,
): string[] {
  const safeHeader = header.slice(0, maxLength);
  if (lines.length === 0) {
    return [safeHeader];
  }

  const messages: string[] = [];
  let current = safeHeader;

  for (const rawLine of lines) {
    const maxLineLength = Math.max(1, maxLength - safeHeader.length - 1);
    const line = rawLine.length > maxLineLength ? `${rawLine.slice(0, maxLineLength - 1)}…` : rawLine;
    const candidate = `${current}\n${line}`;

    if (candidate.length <= maxLength) {
      current = candidate;
      continue;
    }

    if (current !== safeHeader) {
      messages.push(current);
      current = `${safeHeader}\n${line}`;
    } else {
      messages.push(candidate.slice(0, maxLength));
      current = safeHeader;
    }
  }

  if (current !== safeHeader || messages.length === 0) {
    messages.push(current);
  }

  return messages;
}

// Modlog チャンネルへメッセージを送信する。見つからない・送れない場合は warn を残して続行する。
export async function sendRaidModlog(
  ctx: RaidModlogDeps,
  guildId: string,
  header: string,
  lines: readonly string[] = [],
): Promise<void> {
  const settings = await getMergedAutoModSettings(ctx, guildId).catch((err) => {
    ctx.log.warn({ err, guildId }, "raid modlog settings load failed");
    return null;
  });

  const channelId = settings?.modlogChannelId.trim() ?? "";
  if (!channelId || !/^\d+$/.test(channelId)) {
    ctx.log.warn({ guildId }, "raid modlog channel is not configured");
    return;
  }

  const channel =
    ctx.client.channels.cache.get(channelId)
    ?? (await ctx.client.channels.fetch(channelId).catch((err) => {
      ctx.log.warn({ err, guildId, channelId }, "raid modlog channel fetch failed");
      return null;
    }));

  if (!channel?.isTextBased() || channel.isDMBased()) {
    ctx.log.warn({ guildId, channelId }, "raid modlog channel missing or not guild text");
    return;
  }

  const chunks = splitModlogLines(header, lines);
  for (const content of chunks) {
    try {
      await channel.send({
        content,
        allowedMentions: { parse: [] },
      });
    } catch (err) {
      ctx.log.warn({ err, guildId, channelId }, "raid modlog send failed");
    }
  }
}

// Kick 対象者のログを5秒バッチへ追加する。
export function enqueueRaidKickModlog(
  ctx: RaidModlogDeps,
  guildId: string,
  entry: string,
  flushIntervalMs = KICK_BATCH_FLUSH_INTERVAL_MS,
): void {
  let state = kickBatches.get(guildId);
  if (!state) {
    state = { ctx, entries: [], timer: null };
    kickBatches.set(guildId, state);
  } else {
    state.ctx = ctx;
  }

  state.entries.push(entry);

  if (!state.timer) {
    state.timer = setTimeout(() => {
      void flushRaidKickModlog(guildId).catch((err) => {
        ctx.log.warn({ err, guildId }, "raid kick modlog batch flush failed");
      });
    }, flushIntervalMs);
  }
}

// 指定ギルドの溜まっている Kick ログをすべて送信し、タイマーを解放する。
export async function flushRaidKickModlog(guildId: string): Promise<void> {
  const state = kickBatches.get(guildId);
  if (!state) {
    return;
  }

  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }

  const entries = state.entries.splice(0, state.entries.length);
  kickBatches.delete(guildId);

  if (entries.length === 0) {
    return;
  }

  await sendRaidModlog(
    state.ctx,
    guildId,
    `[Raidモード] 参加者をKickしました (${entries.length}件)`,
    entries,
  );
}

// 全ギルドの Kick ログを送信し、すべてのタイマーを解放する（Bot 停止時用）。
export async function flushAllRaidKickModlogs(): Promise<void> {
  const guildIds = [...kickBatches.keys()];
  for (const guildId of guildIds) {
    await flushRaidKickModlog(guildId);
  }
}
