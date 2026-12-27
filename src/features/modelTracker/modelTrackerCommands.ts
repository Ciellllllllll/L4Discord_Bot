import {
  MessageFlags,
  PermissionFlagsBits,
  type PermissionsBitField,
  type GuildMember,
} from "discord.js";
import type { SlashCommandInteraction } from "../../core/slashCommandInteraction.js";
import type { CoreDeps } from "../../core/deps.js";
import { isAdmin } from "../../core/permission.js";
import { PostgresModelTrackerRepository } from "./modelTrackerRepository.js";
import { vendorLabel } from "./modelTrackerVendors.js";

type ModelTrackerCommandDeps = Pick<CoreDeps, "config" | "mainPgPool">;

/** /model_tracker の入口。通知先・会社ごとのロール・設定の表示を扱う（管理者だけ）。 */
export async function handleModelTrackerCommand(
  interaction: SlashCommandInteraction,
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

/**
 * 通知の投稿に必要なのに、Bot に足りない権限の名前を返す。
 * appPermissions は、コマンドを実行したチャンネルでの Bot の権限（Discord が操作ごとに送ってくる）。
 */
export function missingNotificationPermissions(
  appPermissions: Readonly<PermissionsBitField>,
  isThread: boolean,
): string[] {
  const required = [
    { flag: PermissionFlagsBits.ViewChannel, name: "チャンネルを見る" },
    isThread
      ? { flag: PermissionFlagsBits.SendMessagesInThreads, name: "スレッドでメッセージを送信" }
      : { flag: PermissionFlagsBits.SendMessages, name: "メッセージを送信" },
    // 正式公開の通知は、もとの LEAK の投稿への返信で送る。返信にはこの権限が要る
    { flag: PermissionFlagsBits.ReadMessageHistory, name: "メッセージ履歴を読む" },
  ];
  return required
    .filter((permission) => !appPermissions.has(permission.flag))
    .map((permission) => permission.name);
}

async function handleOn(
  interaction: SlashCommandInteraction,
  repo: PostgresModelTrackerRepository,
  guildId: string,
): Promise<void> {
  // 送れないチャンネルを通知先にすると、通知が届かないまま気付けないため、設定の前に弾く
  if (!interaction.channel?.isSendable()) {
    await interaction.reply({ content: "このチャンネルには通知を投稿できません。", flags: MessageFlags.Ephemeral });
    return;
  }
  const missing = missingNotificationPermissions(
    interaction.appPermissions,
    interaction.channel.isThread(),
  );
  if (missing.length > 0) {
    await interaction.reply({
      content: `Bot にこのチャンネルの権限が足りないため、通知先にできません。不足: ${missing.join("、")}`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await repo.setChannel(guildId, interaction.channelId);
  await interaction.reply({
    content: "このチャンネルに、AIの新しいモデルを通知します。確認は1分ごとに行います。",
    flags: MessageFlags.Ephemeral,
  });
}

async function handleOff(
  interaction: SlashCommandInteraction,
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
  interaction: SlashCommandInteraction,
  repo: PostgresModelTrackerRepository,
  guildId: string,
): Promise<void> {
  const vendor = interaction.options.getString("vendor", true);
  const role = interaction.options.getRole("role");
  await repo.setVendorRole(guildId, vendor, role?.id ?? null);
  const contentLines = role
    ? [`${vendorLabel(vendor)} の新しいモデルを通知するとき、<@&${role.id}> をメンションします。`]
    : [`${vendorLabel(vendor)} のロールのメンションを解除しました。`];

  // メンションできないロールも設定はできるが、通知のカードに名前が出るだけで、メンバーには届かない
  const canMention = !role
    || role.mentionable
    || interaction.appPermissions.has(PermissionFlagsBits.MentionEveryone);
  if (!canMention) {
    contentLines.push(
      "⚠️ このロールはメンションが許可されていないため、通知が鳴らない可能性があります。",
      "ロールの設定でメンションを許可するか、Bot に「全てのロールにメンション」の権限を付けてください。",
    );
  }
  await interaction.reply({
    content: contentLines.join("\n"),
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

async function handleStatus(
  interaction: SlashCommandInteraction,
  repo: PostgresModelTrackerRepository,
  guildId: string,
): Promise<void> {
  const channelId = await repo.getChannelId(guildId);
  const vendorRoles = await repo.getVendorRoles(guildId);
  const roleLines = [...vendorRoles].map(
    ([vendor, roleId]) => `- ${vendorLabel(vendor)}: <@&${roleId}>`,
  );
  const content = [
    `通知先: ${channelId ? `<#${channelId}>` : "未設定（通知は停止中）"}`,
    "会社ごとのロール:",
    roleLines.length > 0 ? roleLines.join("\n") : "- なし",
  ].join("\n");
  await interaction.reply({
    content,
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}
