import { ComponentCardBuilder, componentCardsPayload } from "../../core/componentCard.js";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  PermissionFlagsBits,
  type ButtonInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import {
  buildAutoModPanelPayload,
  reconcileAutoModPanel,
  resolveAutoModAdminChannelId,
} from "./autoModerationPanel.js";
import { getMergedAutoModSettings, updateAutoModSettings } from "./autoModerationSettings.js";
import {
  AUTOMOD_RAID_CANCEL_PREFIX,
  AUTOMOD_RAID_CONFIRM_PREFIX,
  AUTOMOD_SELECT_PREFIX,
  PANEL_TOGGLE_OPTIONS,
} from "./autoModerationTypes.js";
import { activateRaidMode, deactivateRaidMode } from "./raidMode.js";
import { getRaidSession } from "./raidSessionRepo.js";

export async function handleAutoModStringSelect(
  interaction: StringSelectMenuInteraction,
  ctx: Pick<CoreDeps, "config" | "automodDb" | "db">,
): Promise<boolean> {
  if (!interaction.customId.startsWith(AUTOMOD_SELECT_PREFIX)) return false;
  const guildId = interaction.customId.slice(AUTOMOD_SELECT_PREFIX.length);
  if (!interaction.guild || interaction.guild.id !== guildId) {
    await interaction.reply({ content: "サーバーが一致しません。", flags: MessageFlags.Ephemeral });
    return true;
  }

  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    await interaction.reply({ content: "権限がありません。", flags: MessageFlags.Ephemeral });
    return true;
  }

  const current = await getMergedAutoModSettings(ctx, guildId);
  const currentRaidSession = await getRaidSession(ctx.automodDb, guildId);
  const currentRaidEnabled = currentRaidSession !== null;
  const selected = new Set(interaction.values);
  const nextState: Record<string, boolean> = {};
  for (const item of PANEL_TOGGLE_OPTIONS) {
    nextState[item.key] = selected.has(item.key);
  }

  const changedKeys = PANEL_TOGGLE_OPTIONS.map((item) => item.key).filter((key) => {
    const currentValue = key === "raidMode" ? currentRaidEnabled : Boolean(current[key]);
    return currentValue !== Boolean(nextState[key]);
  });

  const raidModeChanged = changedKeys.includes("raidMode");
  const directPatch: Partial<typeof current> = {};
  for (const key of changedKeys) {
    if (key !== "raidMode") {
      (directPatch as Record<string, boolean>)[key] = nextState[key]!;
    }
  }

  if (Object.keys(directPatch).length > 0) {
    await updateAutoModSettings(ctx, guildId, directPatch);
  }

  const payload = await buildAutoModPanelPayload(ctx, guildId);
  await interaction.update(payload);

  if (raidModeChanged) {
    const nextEnabled = nextState.raidMode!;
    const confirmStyle = nextEnabled ? ButtonStyle.Danger : ButtonStyle.Primary;
    const confirmDescription = nextEnabled
      ? [
          "Raidモードを **発動** しますか？",
          "承認すると以下の処理を実行します。",
          "- サーバーの招待を一時停止",
          "- 全チャンネルで管理者以外の投稿・スレッド作成を禁止",
          "- 発動中に新規参加したアカウント（Bot を含む）を全員 Kick",
          "承認ボタンを押すまで実行されません。",
        ].join("\n")
      : [
          "Raidモードを **終了** しますか？",
          "承認すると以下の処理を実行します。",
          "- 新規参加者の自動 Kick を停止",
          "- 発動前から停止していなかった場合のみ招待を再開",
          "- 全チャンネルの投稿権限を元の状態へ復元",
          "承認ボタンを押すまで実行されません。",
        ].join("\n");
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${AUTOMOD_RAID_CONFIRM_PREFIX}${guildId}:${nextEnabled ? "1" : "0"}`)
        .setLabel("承認")
        .setStyle(confirmStyle),
      new ButtonBuilder()
        .setCustomId(`${AUTOMOD_RAID_CANCEL_PREFIX}${guildId}`)
        .setLabel("キャンセル")
        .setStyle(ButtonStyle.Secondary),
    );
    await interaction.followUp({
      ...componentCardsPayload(
        [
          new ComponentCardBuilder()
            .setTitle("Raidモード変更の確認")
            .setDescription(confirmDescription)
            .addFields({ name: "対象サーバーID", value: String(guildId), inline: false }),
        ],
        [row],
      ),
      flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
    });
  }

  return true;
}

export async function handleAutoModRaidButton(interaction: ButtonInteraction, ctx: Pick<CoreDeps, "config" | "automodDb" | "db" | "log" | "client">): Promise<boolean> {
  if (
    !interaction.customId.startsWith(AUTOMOD_RAID_CONFIRM_PREFIX) &&
    !interaction.customId.startsWith(AUTOMOD_RAID_CANCEL_PREFIX)
  ) {
    return false;
  }

  if (!interaction.guild) {
    await interaction.reply({ content: "サーバー情報を取得できませんでした。", flags: MessageFlags.Ephemeral });
    return true;
  }

  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    await interaction.reply({ content: "権限がありません。", flags: MessageFlags.Ephemeral });
    return true;
  }

  const gid = interaction.guild.id;

  if (interaction.customId.startsWith(AUTOMOD_RAID_CANCEL_PREFIX)) {
    const rest = interaction.customId.slice(AUTOMOD_RAID_CANCEL_PREFIX.length);
    if (rest !== gid) {
      await interaction.reply({ content: "サーバーが一致しません。", flags: MessageFlags.Ephemeral });
      return true;
    }
    await interaction.update({
      ...componentCardsPayload([
        new ComponentCardBuilder()
          .setTitle("Raidモード変更")
          .setDescription("操作をキャンセルしました。"),
      ]),
    });
    return true;
  }

  if (interaction.customId.startsWith(AUTOMOD_RAID_CONFIRM_PREFIX)) {
    const parts = interaction.customId.split(":");
    const guildId = parts[1] ?? "";
    const rawNext = parts[2] ?? "";
    if (guildId !== gid) {
      await interaction.reply({ content: "サーバーが一致しません。", flags: MessageFlags.Ephemeral });
      return true;
    }

    const nextEnabled = rawNext === "1";
    await interaction.deferUpdate();

    let resultDescription: string;
    if (nextEnabled) {
      const result = await activateRaidMode(ctx, interaction.guild, interaction.user.id);
      if (result.status === "missing_permissions") {
        resultDescription = `権限不足のため Raidモードを発動できませんでした。\n不足権限: ${(result.missingPermissions ?? []).join(", ")}`;
      } else if (result.status === "already_active") {
        resultDescription = "Raidモードは既に発動中です。";
      } else if (result.status === "restoring") {
        resultDescription = "現在 Raidモードの復元途中です。先に終了（復元）を完了してください。";
      } else {
        const lines = [
          "Raidモードを **発動** しました。",
          `チャンネルロック: 成功 ${result.lockedCount}件 / 失敗 ${result.failedChannels.length}件`,
        ];
        if (result.inviteError) {
          lines.push(`招待停止に失敗しました: ${result.inviteError}`);
        }
        resultDescription = lines.join("\n");
      }
    } else {
      const result = await deactivateRaidMode(ctx, interaction.guild, interaction.user.id);
      if (result.status === "not_active") {
        resultDescription = "Raidモードは既に終了しています。";
      } else if (result.status === "partial_failure") {
        const lines = [
          "Raidモードの復元が一部失敗しました。パネルから終了をもう一度実行してください（Kick は停止済みです）。",
          `チャンネル復元: 成功 ${result.restoredCount}件 / 失敗 ${result.failedChannels.length}件`,
        ];
        if (result.inviteError) {
          lines.push(`招待再開に失敗しました: ${result.inviteError}`);
        }
        resultDescription = lines.join("\n");
      } else {
        resultDescription = [
          "Raidモードを **終了** し、設定を復元しました。",
          `チャンネル復元: ${result.restoredCount}件`,
        ].join("\n");
      }
    }

    await interaction.editReply({
      ...componentCardsPayload([
        new ComponentCardBuilder()
          .setTitle("Raidモード変更")
          .setDescription(resultDescription),
      ]),
    });

    const adminCh = await resolveAutoModAdminChannelId(ctx, guildId);
    if (adminCh) {
      await reconcileAutoModPanel(ctx, interaction.guild, adminCh).catch((err) => {
        ctx.log.warn({ err, guildId, channelId: adminCh }, "automod panel reconcile after raid toggle failed");
      });
    }

    return true;
  }

  return false;
}
