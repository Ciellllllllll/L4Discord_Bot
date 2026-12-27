import type { SlashCommandInteraction } from "../../core/slashCommandInteraction.js";
import { ComponentCardBuilder, componentCardsPayload } from "../../core/componentCard.js";
import type { CoreDeps } from "../../core/deps.js";
import { listTopStampUsers } from "./stampUsageStore.js";

// スタンプ利用ランキングを表示するコマンド。
export async function handleStampRankCommand(interaction: SlashCommandInteraction, ctx: Pick<CoreDeps, "db">): Promise<void> {
  await interaction.deferReply();
  const rows = await listTopStampUsers(ctx, interaction.guildId!);
  if (rows.length === 0) {
    await interaction.editReply({ content: "スタンプランキングデータがありません。" });
    return;
  }
  const lines = rows.map((r, i) => `${i + 1}. <@${r.user_id}> - ${Number(r.total).toLocaleString("ja-JP")}回`);
  const card = new ComponentCardBuilder().setTitle("スタンプ利用ランキング TOP10").setDescription(lines.join("\n"));
  await interaction.editReply({ ...componentCardsPayload([card]), allowedMentions: { parse: ["users"] } });
}
