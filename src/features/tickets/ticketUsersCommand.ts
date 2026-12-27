import { MessageFlags, type GuildMember } from "discord.js";
import type { SlashCommandInteraction } from "../../core/slashCommandInteraction.js";
import type { CoreDeps } from "../../core/deps.js";
import { isAdmin } from "../../core/permission.js";
import { listTicketUsageSummaries, type TicketUsageDeps } from "./ticketUsageStats.js";

// Ticket の利用状況を表示するコマンド。
export async function handleTicketUsersCommand(
  interaction: SlashCommandInteraction,
  ctx: Pick<CoreDeps, "config"> & TicketUsageDeps,
  member: GuildMember | null,
): Promise<void> {
  if (!member || !isAdmin(member, ctx.config)) {
    await interaction.reply({ content: "権限がありません。", flags: MessageFlags.Ephemeral });
    return;
  }
  const limit = interaction.options.getInteger("limit") ?? 15;
  const rows = await listTicketUsageSummaries(ctx, interaction.guildId!, limit);
  if (rows.length === 0) {
    await interaction.reply({ content: "Ticket 利用データがありません。", flags: MessageFlags.Ephemeral });
    return;
  }
  const lines = rows.map((row, i) => {
    const lastUsedAt = row.lastUsedAt ? `<t:${Math.floor(new Date(row.lastUsedAt).getTime() / 1000)}:R>` : "-";
    return [`${i + 1}. <@${row.userId}>`, `total=${row.totalCount}`, `modmail=${row.modmailCount}`, `appeal=${row.appealCount}`, `last=${lastUsedAt}`].join(" / ");
  });
  await interaction.reply({ content: lines.join("\n").slice(0, 2000), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}
