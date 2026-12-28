import type { Guild } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { runNologToggleAndBuildEmbed, trySendNologEmbedInChannel } from "../messageLog/messageLogNolog.js";

// 作成した一時VCをメッセージログの対象外にし、VC内へ案内を送る。
// パネルとAIのどちらから作っても同じ扱いにするため、両方の入口から呼ぶ。
export async function excludeTemporaryVcFromLog(
  ctx: Pick<CoreDeps, "db" | "log" | "client">,
  guild: Guild,
  channelId: string,
): Promise<void> {
  const botId = ctx.client.user?.id;
  if (!botId) {
    return;
  }

  // チャンネルの取得より先にログ除外を確定させ、取得失敗でも除外が残るようにする。
  const nologEmbed = await runNologToggleAndBuildEmbed(ctx.db, guild.id, channelId, botId);
  const created = await guild.channels.fetch(channelId).catch(() => null);
  if (created) {
    await trySendNologEmbedInChannel(created, nologEmbed, ctx.log, botId);
  }
}
