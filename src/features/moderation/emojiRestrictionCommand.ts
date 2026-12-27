import { MessageFlags, type GuildMember } from "discord.js";
import type { SlashCommandInteraction } from "../../core/slashCommandInteraction.js";
import type { CoreDeps } from "../../core/deps.js";
import { getGuildSettingsData, upsertGuildSettingsData } from "../../core/guildSettings.js";
import { isAdmin } from "../../core/permission.js";

// 絵文字制限の対象ユーザーを追加・解除するコマンド。
export async function handleEmojiRestrictionCommand(
  interaction: SlashCommandInteraction,
  ctx: Pick<CoreDeps, "config" | "db">,
  member: GuildMember | null,
  restrict: boolean,
): Promise<void> {
  if (!member || !isAdmin(member, ctx.config)) {
    await interaction.reply({ content: "権限がありません。", flags: MessageFlags.Ephemeral });
    return;
  }
  const target = interaction.options.getUser("user", true);
  const guildId = interaction.guildId!;
  const cur = await getGuildSettingsData(ctx.db, guildId);
  const ids = new Set(cur.emoji_restricted_user_ids ?? []);
  if (restrict) ids.add(target.id);
  else ids.delete(target.id);
  await upsertGuildSettingsData(ctx.db, guildId, { emoji_restricted_user_ids: [...ids] });
  await interaction.reply({
    content: `${restrict ? "絵文字制限を付与" : "絵文字制限を解除"}: ${target.tag}`,
    flags: MessageFlags.Ephemeral,
  });
}
