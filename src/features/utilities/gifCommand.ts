import { MessageFlags, type GuildMember } from "discord.js";
import type { SlashCommandInteraction } from "../../core/slashCommandInteraction.js";
import type { CoreDeps } from "../../core/deps.js";
import { getGuildSettingsData, upsertGuildSettingsData } from "../../core/guildSettings.js";
import { isAdmin } from "../../core/permission.js";
import {
  GIF_AUTO_REPLY_URL_MAX_LENGTH,
  parseGifAutoReplySetting,
  parseGifAutoReplyUrl,
} from "./gifAutoReply.js";

// GIF自動返信: 設定の登録・解除・確認を行うコマンド。
export async function handleGifCommand(
  interaction: SlashCommandInteraction,
  ctx: Pick<CoreDeps, "config" | "db">,
  member: GuildMember | null,
): Promise<void> {
  if (!member || !isAdmin(member, ctx.config)) {
    await interaction.reply({ content: "権限がありません。", flags: MessageFlags.Ephemeral });
    return;
  }

  const subcommand = interaction.options.getSubcommand();
  const guildId = interaction.guildId!;
  if (subcommand === "set") {
    const triggerUrl = parseGifAutoReplyUrl(interaction.options.getString("trigger_url", true));
    const responseUrl = parseGifAutoReplyUrl(interaction.options.getString("response_url", true));
    if (!triggerUrl || !responseUrl) {
      await interaction.reply({
        content: `検知URLと返信URLはHTTP(S) URLを${GIF_AUTO_REPLY_URL_MAX_LENGTH}文字以内で指定してください。`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await upsertGuildSettingsData(ctx.db, guildId, {
      gif_auto_reply: { trigger_url: triggerUrl, response_url: responseUrl },
    });
    await interaction.reply({
      content: ["GIF自動返信を設定しました。", `検知: <${triggerUrl}>`, `返信: <${responseUrl}>`].join("\n"),
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    return;
  }

  if (subcommand === "clear") {
    await upsertGuildSettingsData(ctx.db, guildId, { gif_auto_reply: undefined });
    await interaction.reply({ content: "GIF自動返信設定を解除しました。", flags: MessageFlags.Ephemeral });
    return;
  }

  const setting = parseGifAutoReplySetting((await getGuildSettingsData(ctx.db, guildId)).gif_auto_reply);
  await interaction.reply(setting ? {
    content: ["現在のGIF自動返信設定", `検知: <${setting.trigger_url}>`, `返信: <${setting.response_url}>`].join("\n"),
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  } : {
    content: "GIF自動返信は設定されていません。`/gif set` で設定できます。",
    flags: MessageFlags.Ephemeral,
  });
}
