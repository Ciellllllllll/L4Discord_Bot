import {
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  type GuildMember,
} from "discord.js";
import type { SlashCommandInteraction } from "../../core/slashCommandInteraction.js";
import type { CoreDeps } from "../../core/deps.js";
import { isAdmin } from "../../core/permission.js";

// /member_count_setup でメンバー数表示用のカテゴリとボイスチャンネルを作成する。
export async function handleMemberCountSetup(
  interaction: SlashCommandInteraction,
  ctx: Pick<CoreDeps, "config">,
  member: GuildMember | null,
): Promise<void> {
  // 実行者の管理者権限と Bot のチャンネル管理権限を確認する。
  if (!member || !isAdmin(member, ctx.config)) {
    await interaction.reply({ content: "権限がありません。", flags: MessageFlags.Ephemeral });
    return;
  }
  const guild = interaction.guild;
  if (!guild?.members.me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
    await interaction.reply({
      content: "BOTにチャンネル管理権限が必要です。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // カテゴリと総メンバー数用のボイスチャンネルを順に作成して結果を返す。
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const category = await guild.channels.create({
    name: "Member Count",
    type: ChannelType.GuildCategory,
    reason: "member_count_setup",
  });
  await guild.channels.create({
    name: "総メンバー数",
    type: ChannelType.GuildVoice,
    parent: category.id,
    reason: "member_count_setup",
  });
  await interaction.editReply(`カテゴリとボイスチャンネルを作成しました: ${category.name}`);
}
