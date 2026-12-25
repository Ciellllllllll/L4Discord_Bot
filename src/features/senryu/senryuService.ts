import { ChannelType } from "discord.js";
import type { Message } from "discord.js";
import { senryuCandidate575MismatchScore } from "./senryuDetector.js";
import {
  isChannelMutedBySettings,
  isChannelMutedForSenryu,
  muteChannelForSenryuPersisted,
} from "./senryuFilters.js";
import { getGuildSettingsData } from "../../core/guildSettings.js";
import { detectSenryu, type SenryuRun, type SenryuServiceDeps } from "./senryuDetection.js";
import {
  capLongCharacterRuns,
  containsDiscordTokens,
  containsSpoiler,
  isPureAsciiText,
  normalizeSenryuText,
  replySenryu,
  stripSpoilerMarkers,
} from "./senryuText.js";
import type { SenryuRepository } from "./senryuRepository.js";
import type { SenryuCandidate } from "./senryuTypes.js";

function isPermissionLikeDiscordError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: number; message?: string };
  if (e.code === 50001 || e.code === 50013) return true;
  const m = e.message ?? "";
  if (/missing access/i.test(m)) return true;
  if (/missing permissions/i.test(m)) return true;
  if (/reply/i.test(m) && /permission/i.test(m)) return true;
  return false;
}

export type { SenryuServiceDeps };

async function isSenryuChannelMuted(ctx: SenryuServiceDeps, message: Message): Promise<boolean> {
  const channelIds = [message.channel.id];
  if (message.channel.isThread()) {
    const p = message.channel.parentId;
    if (p) channelIds.push(p);
  }
  if (channelIds.some((channelId) => isChannelMutedForSenryu(channelId))) return true;

  const guildId = message.guild?.id ?? message.guildId;
  if (!guildId || !("db" in ctx) || !ctx.db) return false;
  try {
    const settings = await getGuildSettingsData(ctx.db, guildId);
    return channelIds.some((channelId) => isChannelMutedBySettings(channelId, settings.senryu_muted_channel_ids));
  } catch (err) {
    ctx.log.warn({ err, guildId, channelId: message.channel.id }, "senryu muted channel settings load failed");
    return false;
  }
}

// 川柳の検出対象かを調べる。対象外のときは、その理由を返す。
async function findSkipReason(ctx: SenryuServiceDeps, message: Message): Promise<string | null> {
  const { config } = ctx;
  if (!message.author) {
    return "no_author";
  }
  if (message.author.bot) {
    return "author_bot";
  }
  if (
    message.channel.type === ChannelType.DM ||
    message.channel.type === ChannelType.GroupDM
  ) {
    return "dm_or_group_dm";
  }
  if (!config.SENRYU_ENABLED) {
    return "senryu_disabled";
  }
  if (!message.guild || message.guild.id !== config.GUILD_ID) {
    return "guild_mismatch";
  }

  if (!message.content.trim()) {
    return "empty_content";
  }
  if (message.content.length > config.SENRYU_MAX_CONTENT_LENGTH) {
    return "content_too_long";
  }
  if (await isSenryuChannelMuted(ctx, message)) {
    return "channel_muted";
  }
  if (containsDiscordTokens(message.content)) {
    return "discord_tokens";
  }
  return null;
}

// 検出した川柳を保存し、保存した行の ID を返す。
async function saveCandidate(
  run: SenryuRun,
  repo: SenryuRepository,
  candidate: SenryuCandidate,
  spoiler: boolean,
): Promise<string> {
  const { message, base } = run;
  const rec = await repo.saveSenryu({
    guildId: message.guild!.id,
    channelId: message.channel.id,
    messageId: message.id,
    authorId: message.author.id,
    kamigo: candidate.kamigo,
    nakashichi: candidate.nakashichi,
    shimogo: candidate.shimogo,
    formatted: candidate.formatted,
    sourceContent: message.content,
    spoiler,
    detectedAt: new Date().toISOString(),
  });
  run.ctx.log.info(
    { ...base, recordId: rec.id, candidateFormatted: candidate.formatted },
    "senryu save ok",
  );
  return rec.id;
}

// 返信に失敗したときの後始末: 保存を取り消し、権限が足りないときは検出を止める。
async function undoAfterReplyFailure(
  run: SenryuRun,
  repo: SenryuRepository,
  savedId: string | undefined,
  err: unknown,
): Promise<void> {
  const { ctx, message, base } = run;
  const { log, config } = ctx;
  if (savedId) {
    try {
      await repo.deleteSenryu(savedId);
      log.info({ ...base, recordId: savedId }, "senryu rollback ok");
    } catch (rbErr) {
      log.error({ ...base, err: rbErr, recordId: savedId }, "senryu rollback failed");
    }
  }

  if (config.SENRYU_AUTO_MUTE_ON_PERMISSION_ERROR && isPermissionLikeDiscordError(err)) {
    await muteChannelForSenryuPersisted(ctx.db, message.guild!.id, message.channel.id).catch((persistErr) => {
      log.warn({ ...base, err: persistErr, channelId: message.channel.id }, "senryu auto-mute persist failed");
    });
    log.warn({ ...base, channelId: message.channel.id }, "senryu auto-muted channel after permission error");
  }
}

// 川柳の検出から、保存・返信までを行う。処理したときだけ true を返す。
export async function runSenryuPipeline(
  ctx: SenryuServiceDeps,
  message: Message,
  repo: SenryuRepository,
): Promise<boolean> {
  const { log, config } = ctx;
  const base = {
    guildId: message.guildId ?? "",
    channelId: message.channel.id,
    messageId: message.id,
    authorId: message.author.id,
  };

  const logSkip = (reason: string): void => {
    log.info(
      {
        ...base,
        reason,
        contentLength: message.content.length,
      },
      "senryu skipped",
    );
  };

  const skipReason = await findSkipReason(ctx, message);
  if (skipReason) {
    logSkip(skipReason);
    return false;
  }

  // メッセージを整えて、川柳を探す。
  const run: SenryuRun = { ctx, message, base, logSkip };
  const content = message.content;
  const spoiler = containsSpoiler(content);
  const stripped = stripSpoilerMarkers(content);
  const normalized = normalizeSenryuText(stripped);
  // 純 ASCII には日本語の読みが付かず川柳候補にならないため、文字種の区切りを入れる前・解析前にスキップする。
  if (isPureAsciiText(normalized)) {
    logSkip("ascii_only");
    return false;
  }
  const analysisText = capLongCharacterRuns(normalized);
  const candidate = await detectSenryu(run, analysisText);

  if (!candidate) {
    return false;
  }

  const moraTolerance = config.SENRYU_DETECTOR_MODE === "go-worker"
    ? 0
    : config.SENRYU_MORA_TOLERANCE === 1 ? 1 : 0;

  log.info(
    {
      ...base,
      candidateFormatted: candidate.formatted,
      contentLength: content.length,
      senryuMoraTolerance: moraTolerance,
      senryuBestCandidate: config.SENRYU_BEST_CANDIDATE,
      senryu575MismatchScore: senryuCandidate575MismatchScore(candidate),
      senryuMoraUsed: candidate.moraUsed,
    },
    "senryu 575 detected",
  );

  // 保存する。保存できなければ返信しない。
  let savedId: string | undefined;
  if (config.SENRYU_SAVE_ENABLED) {
    try {
      savedId = await saveCandidate(run, repo, candidate, spoiler);
    } catch (err) {
      log.error({ ...base, err }, "senryu save failed");
      return false;
    }
  }

  if (!config.SENRYU_REPLY_ENABLED) {
    return true;
  }

  try {
    await replySenryu(message, candidate, spoiler);
    log.info({ ...base, candidateFormatted: candidate.formatted }, "senryu reply ok");
    return true;
  } catch (err) {
    log.error(
      {
        ...base,
        err,
        errorCode: (err as { code?: number }).code,
        candidateFormatted: candidate.formatted,
      },
      "senryu reply failed",
    );

    await undoAfterReplyFailure(run, repo, savedId, err);
    return false;
  }
}
