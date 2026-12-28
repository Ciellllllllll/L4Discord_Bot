import type { Message } from "discord.js";
import type { BotContext } from "../bot/context.js";
import { isOwner } from "../core/permission.js";
import { buildSetupEntryButtonRow } from "../features/panelHub/setupWizard.js";
import { reloadPanelsFromGuildSettings } from "../features/panelHub/panelService.js";
import { handleNologPrefixCommand } from "../features/messageLog/messageLogNolog.js";
import { handlePacchiPrefixMessage } from "../features/pacchi/pacchiPrefix.js";
import { handleLolPrefixCommand } from "../features/lolWatcher/lolWatcherCommands.js";

const PREFIX = "!";

export async function handlePrefixMessage(message: Message, ctx: BotContext): Promise<boolean> {
  if (message.author.bot) return false;
  if (!message.guildId || message.guildId !== ctx.config.GUILD_ID) return false;
  const raw = message.content.trim();
  if (!raw.startsWith(PREFIX)) return false;
  const without = raw.slice(PREFIX.length).trim();
  const [cmd, ...args] = without.split(/\s+/);
  const lower = cmd.toLowerCase();

  if (lower.startsWith("pacchi_")) {
    return await handlePacchiPrefixMessage(message, ctx, lower, args);
  }

  if (lower === "setup") {
    if (!isOwner(message.author.id, ctx.config)) {
      await message.reply("OWNER専用です。");
      ctx.log.info({ command: "setup", userId: message.author.id, outcome: "not_owner" }, "prefix command");
      return true;
    }
    await message.reply({
      content:
        "**OWNER向け:** **ADMIN 用**（メッセージログ・リアクションロール管理など）、**VC 用**（仮チャンネル作成）、**お問い合わせ用**の送信先をそれぞれ選ぶには、下のボタンから続行してください。",
      components: [buildSetupEntryButtonRow()],
    });
    ctx.log.info({ command: "setup", userId: message.author.id, outcome: "setup_prompt_sent" }, "prefix command");
    return true;
  }

  if (lower === "nolog") {
    return await handleNologPrefixCommand(message, ctx);
  }

  if (lower === "lol") {
    return await handleLolPrefixCommand(message, ctx);
  }

  if (lower === "reload") {
    if (!isOwner(message.author.id, ctx.config)) {
      await message.reply("OWNER専用です。");
      ctx.log.info({ command: "reload", userId: message.author.id, outcome: "not_owner" }, "prefix command");
      return true;
    }
    const result = await reloadPanelsFromGuildSettings(ctx, message.guildId);
    if (!result.ok && result.reason === "no_channels") {
      await message.reply("先に !Setup でパネル送信先チャンネルを設定してください。");
      ctx.log.info({ command: "reload", userId: message.author.id, outcome: "no_channels" }, "prefix command");
      return true;
    }
    await message.reply("!Setup で保存したチャンネル設定のまま、常設パネルを再同期しました。");
    ctx.log.info({ command: "reload", userId: message.author.id, outcome: "ok" }, "prefix command");
    return true;
  }

  if (["start", "kill", "guard", "see"].includes(lower)) {
    await message.reply("人狼コマンドは準備中です。");
    ctx.log.info({ command: lower, userId: message.author.id, outcome: "stub" }, "prefix command");
    return true;
  }

  if (lower === "reply") {
    if (!message.channel?.isThread()) {
      await message.reply("!reply はお問い合わせのスレッド内でのみ使用できます。");
      ctx.log.info({ command: "reply", userId: message.author.id, outcome: "not_thread" }, "prefix command");
      return true;
    }
    // スレッド内は messageCreate で Modmail 処理済み。ここには通常届かない。
    ctx.log.debug({ command: "reply", userId: message.author.id }, "prefix !reply after thread handler");
    return true;
  }

  return false;
}
