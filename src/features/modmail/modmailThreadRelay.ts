import { ComponentCardBuilder, componentCardsPayload } from "../../core/componentCard.js";
import { trimMax } from "../../core/text.js";
import type { NewsChannel, TextChannel, ThreadChannel } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { summarizeErrorForLog } from "../../core/logSafeError.js";
import {
  attachmentMetaToJson,
  buildForwardDmFiles,
  type AttachmentMeta,
} from "../../core/discordAttachments.js";
import { logModmailEvent } from "./modmailEventsLog.js";
import type { ModmailThreadRow } from "./modmailRepository.js";
import { formatDiscordTime, splitDiscordText } from "./modmailCards.js";

export type RelayChannel = TextChannel | NewsChannel | ThreadChannel;

async function sendLong(channel: RelayChannel, text: string): Promise<void> {
  for (const chunk of splitDiscordText(text)) {
    await channel.send({ content: chunk || " ", allowedMentions: { parse: [] } });
  }
}

export async function relayUserPayloadToThread(
  ctx: Pick<CoreDeps, "client" | "log" | "ticketDb">,
  row: ModmailThreadRow,
  kind: "User Reply" | "User Reply Attachment" | "User DM 受信",
  body: string,
  attach: AttachmentMeta[],
  opts?: { isFirstTicketMessage?: boolean },
): Promise<boolean> {
  if (!row.thread_id) {
    return false;
  }
  const guild = await ctx.client.guilds.fetch(row.guild_id).catch(() => null);
  if (!guild) {
    return false;
  }
  const thread = await guild.channels.fetch(row.thread_id).catch(() => null);
  if (!thread || !thread.isTextBased()) {
    return false;
  }
  const relayCh = thread as RelayChannel;
  const prefix = opts?.isFirstTicketMessage ? "このメッセージでチケットが作成されました。\n\n" : "";
  const cleaned = trimMax(prefix + (body.trim() || "(本文なし)"), 4000);
  const card = new ComponentCardBuilder().setTitle(kind).setDescription(cleaned).setTimestamp(new Date());
  try {
    await relayCh.send({ ...componentCardsPayload([card]), allowedMentions: { parse: [] } });
  } catch (e) {
    ctx.log.warn({ err: summarizeErrorForLog(e), modmailId: row.id }, "relayUserPayloadToThread failed");
    return false;
  }
  if (attach.length > 0) {
    const fwd = await buildForwardDmFiles(attachmentMetaToJson(attach));
    if (fwd.files.length > 0) {
      await relayCh.send({ files: fwd.files, allowedMentions: { parse: [] } }).catch(() => undefined);
    }
    if (fwd.failed.length > 0) {
      const lines = ["添付の一部転送に失敗しました。", ...fwd.failed.slice(0, 8).map((u) => `- ${u}`)];
      await sendLong(relayCh, lines.join("\n")).catch(() => undefined);
    }
  }
  if (kind === "User DM 受信") {
    void logModmailEvent(ctx, "USER_DM_RECEIVED", {
      ticket_id: row.id,
      guild_id: row.guild_id,
      user_id: row.user_id,
      thread_id: row.thread_id,
      source: "user_send_command",
    });
  } else {
    void logModmailEvent(ctx, "USER_REPLY_RELAY", { ticket_id: row.id, guild_id: row.guild_id, kind });
  }
  return true;
}

export async function relayModalIntakeToThread(
  ctx: Pick<CoreDeps, "client" | "log">,
  row: ModmailThreadRow,
  title: string,
  body: string,
  attach: AttachmentMeta[],
): Promise<void> {
  if (!row.thread_id) return;
  const guild = await ctx.client.guilds.fetch(row.guild_id).catch(() => null);
  if (!guild) return;
  const thread = await guild.channels.fetch(row.thread_id).catch(() => null);
  if (!thread || !thread.isTextBased()) return;
  const relayCh = thread as RelayChannel;

  const card = new ComponentCardBuilder()
    .setTitle("フォーム受付")
    .setDescription("この送信でチケットが作成されました。")
    .addFields(
      { name: "送信日時", value: formatDiscordTime(new Date()), inline: true },
      { name: "タイトル", value: trimMax(title || "(未設定)", 1024), inline: false },
      { name: "相談内容", value: trimMax(body.trim() || "(本文なし)", 2000), inline: false },
    )
    .setTimestamp(new Date());

  await relayCh.send({ ...componentCardsPayload([card]), allowedMentions: { parse: [] } }).catch((e) => {
    ctx.log.warn({ err: summarizeErrorForLog(e), modmailId: row.id }, "relayModalIntakeToThread embed failed");
  });

  if (attach.length > 0) {
    const lines = ["添付ファイル:", ...attach.map((a) => `- ${a.name ?? "?"} | ${a.size ?? 0} bytes | ${a.url ?? "-"}`)];
    await sendLong(relayCh, lines.join("\n")).catch(() => undefined);
    const fwd = await buildForwardDmFiles(attachmentMetaToJson(attach));
    if (fwd.files.length > 0) {
      await relayCh.send({ files: fwd.files, allowedMentions: { parse: [] } }).catch(() => undefined);
    }
    if (fwd.failed.length > 0) {
      const failLines = ["添付の一部転送に失敗しました。", ...fwd.failed.slice(0, 8).map((u) => `- ${u}`)];
      await sendLong(relayCh, failLines.join("\n")).catch(() => undefined);
    }
  }
}
