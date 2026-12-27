import type { SlashCommandInteraction } from "../../core/slashCommandInteraction.js";
import type { VcRankingRepository } from "../../adapters/legacyDb/vcRankingRepository.js";
import { ComponentCardBuilder, componentCardsPayload } from "../../core/componentCard.js";

// VC滞在ランキングを表示するコマンド。
export async function handleVcRankCommand(interaction: SlashCommandInteraction, ctx: { vcRanking: VcRankingRepository }): Promise<void> {
  await interaction.deferReply();
  const period = interaction.options.getString("period", true) as "day" | "week" | "month" | "all";
  const rows = await ctx.vcRanking.getRanking(interaction.guildId!, period);
  if (rows.length === 0) {
    const empty = period === "all"
      ? "VCランキングデータがありません。"
      : "この期間に該当するデータがありません。累計は「全期間」を選ぶか、記録開始後の期間で試してください。";
    await interaction.editReply({ content: empty });
    return;
  }

  const lines = rows.slice(0, 10).map((r, i) => {
    const totalSec = Math.max(0, Math.floor(Number(r.seconds)));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const sec = totalSec % 60;
    return `${i + 1}. <@${r.userId}> - ${h}時間${m}分${sec}秒`;
  });

  const card = new ComponentCardBuilder().setTitle("VC滞在ランキング TOP10").setDescription(lines.join("\n"));
  await interaction.editReply({ ...componentCardsPayload([card]), allowedMentions: { parse: ["users"] } });
}
