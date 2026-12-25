import {
  ComponentCardBuilder,
  componentCardsPayload,
  type ComponentCardsPayload,
} from "../../core/componentCard.js";
import type { CoreDeps } from "../../core/deps.js";
import { getMergedAutoModSettings } from "./autoModerationSettings.js";

// ComponentCardBuilder の TextDisplay 上限（4,000文字）に余裕を持たせた上限。
const MODLOG_CARD_MAX_LENGTH = 3_800;
const CARD_TITLE_OVERHEAD = 5;
const KICK_BATCH_FLUSH_INTERVAL_MS = 5_000;

export type RaidModlogDeps = Pick<CoreDeps, "config" | "automodDb" | "client" | "log">;

type KickBatchState = {
  ctx: RaidModlogDeps;
  entries: string[];
  timer: NodeJS.Timeout | null;
};

const kickBatches = new Map<string, KickBatchState>();

// 行一覧を、1枚のカードに収まる本文チャンクへ分割する。
function splitModlogBodyChunks(lines: readonly string[], maxBodyLength: number): string[] {
  if (lines.length === 0) {
    return [""];
  }

  const chunks: string[] = [];
  let current = "";

  for (const rawLine of lines) {
    const line = rawLine.length > maxBodyLength ? `${rawLine.slice(0, maxBodyLength - 1)}…` : rawLine;
    const candidate = current.length > 0 ? `${current}\n${line}` : line;

    if (candidate.length <= maxBodyLength) {
      current = candidate;
      continue;
    }

    if (current.length > 0) {
      chunks.push(current);
    }
    current = line;
  }

  if (current.length > 0 || chunks.length === 0) {
    chunks.push(current);
  }

  return chunks;
}

// ヘッダーと行一覧を、文字数上限以内に収まる Components v2 カードの配列へ組み立てる。
export function buildRaidModlogPayloads(
  header: string,
  lines: readonly string[] = [],
  maxLength = MODLOG_CARD_MAX_LENGTH,
): ComponentCardsPayload[] {
  const safeHeader = header.slice(0, Math.max(1, maxLength - CARD_TITLE_OVERHEAD));
  const maxBodyLength = Math.max(1, maxLength - safeHeader.length - CARD_TITLE_OVERHEAD);
  const bodyChunks = splitModlogBodyChunks(lines, maxBodyLength);

  return bodyChunks.map((body) => {
    const card = new ComponentCardBuilder()
      .setTitle(safeHeader)
      .setTimestamp();
    if (body.length > 0) {
      card.setDescription(body);
    }
    return componentCardsPayload([card]);
  });
}

// Modlog チャンネルへ Components v2 メッセージを送信する。見つからない・送れない場合は warn を残して続行する。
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

  const payloads = buildRaidModlogPayloads(header, lines);
  for (const payload of payloads) {
    try {
      await channel.send({
        ...payload,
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
