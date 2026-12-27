import { MessageFlags, type GuildMember } from "discord.js";
import type { SlashCommandInteraction } from "../../core/slashCommandInteraction.js";
import type { CoreDeps } from "../../core/deps.js";
import { isAdmin } from "../../core/permission.js";
import { muteChannelForSenryuPersisted } from "./senryuFilters.js";

// 実行したチャンネルの川柳検出を止めるコマンド。
export async function handleSenryuMuteCommand(
  interaction: SlashCommandInteraction,
  ctx: Pick<CoreDeps, "config" | "db" | "log">,
  member: GuildMember | null,
): Promise<void> {
  if (!member || !isAdmin(member, ctx.config)) {
    await interaction.reply({ content: "権限がありません。", flags: MessageFlags.Ephemeral });
    return;
  }
  const channelId = interaction.channelId;
  const mutedChannelIds = await muteChannelForSenryuPersisted(ctx.db, interaction.guildId!, channelId);
  ctx.log.info(
    { channelId, userId: interaction.user.id, command: "mute", mutedChannelCount: mutedChannelIds.length },
    "senryu: channel muted via slash command",
  );
  await interaction.reply({
    content:
      "このチャンネルでの川柳検出をオフにしました。メッセージの川柳は検出・返信されません。（親フォーラム／テキストチャンネルをミュートした場合は、その下のスレッドでも検出がスキップされます）",
    flags: MessageFlags.Ephemeral,
  });
}
