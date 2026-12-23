import { MessageFlags, type ChatInputCommandInteraction, type GuildMember } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { isAdmin } from "../../core/permission.js";
import { PostgresModelTrackerRepository } from "./modelTrackerRepository.js";
import { vendorLabel } from "./modelTrackerVendors.js";

type ModelTrackerCommandDeps = Pick<CoreDeps, "config" | "mainPgPool">;

/** /model_tracker の入口。通知先・会社ごとのロール・設定の表示を扱う（管理者だけ）。 */
export async function handleModelTrackerCommand(
  interaction: ChatInputCommandInteraction,
  ctx: ModelTrackerCommandDeps,
  member: GuildMember | null,
): Promise<void> {
  if (!member || !isAdmin(member, ctx.config)) {
    await interaction.reply({ content: "この操作には管理者権限が必要です。", flags: MessageFlags.Ephemeral });
    return;
  }

  // handleSlashCommand がサーバー内のコマンドだけを通すため、guildId は必ずある
  const guildId = interaction.guildId!;
  const repo = new PostgresModelTrackerRepository(ctx.mainPgPool);
  switch (interaction.options.getSubcommand(true)) {
    case "on":
      return handleOn(interaction, repo, guildId);
    case "off":
      return handleOff(interaction, repo, guildId);
    case "role":
      return handleRole(interaction, repo, guildId);
    case "status":
      return handleStatus(interaction, repo, guildId);
  }
}

async function handleOn(
  interaction: ChatInputCommandInteraction,
  repo: PostgresModelTrackerRepository,
  guildId: string,
): Promise<void> {
  if (!interaction.channel?.isSendable()) {
    await interaction.reply({ content: "このチャンネルには通知を投稿できません。", flags: MessageFlags.Ephemeral });
    return;
  }
  await repo.setChannel(guildId, interaction.channelId);
  await interaction.reply({
    content: "このチャンネルに、AIの新しいモデルを通知します。確認は10分ごとに行います。",
    flags: MessageFlags.Ephemeral,
  });
}

async function handleOff(
  interaction: ChatInputCommandInteraction,
  repo: PostgresModelTrackerRepository,
  guildId: string,
): Promise<void> {
  const disabled = await repo.disable(guildId);
  await interaction.reply({
    content: disabled ? "AIの新しいモデルの通知を停止しました。" : "通知は有効になっていません。",
    flags: MessageFlags.Ephemeral,
  });
}

async function handleRole(
  interaction: ChatInputCommandInteraction,
  repo: PostgresModelTrackerRepository,
  guildId: string,
): Promise<void> {
  const vendor = interaction.options.getString("vendor", true);
  const role = interaction.options.getRole("role");
  await repo.setVendorRole(guildId, vendor, role?.id ?? null);
  const content = role
    ? `${vendorLabel(vendor)} の新しいモデルを通知するとき、<@&${role.id}> をメンションします。`
    : `${vendorLabel(vendor)} のロールのメンションを解除しました。`;
  await interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

async function handleStatus(
  interaction: ChatInputCommandInteraction,
  repo: PostgresModelTrackerRepository,
  guildId: string,
): Promise<void> {
  const channelId = await repo.getChannelId(guildId);
  const vendorRoles = await repo.getVendorRoles(guildId);
  const roleLines = [...vendorRoles].map(([vendor, roleId]) => `- ${vendorLabel(vendor)}: <@&${roleId}>`);
  const content = [
    `通知先: ${channelId ? `<#${channelId}>` : "未設定（通知は停止中）"}`,
    "会社ごとのロール:",
    roleLines.length > 0 ? roleLines.join("\n") : "- なし",
  ].join("\n");
  await interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}
