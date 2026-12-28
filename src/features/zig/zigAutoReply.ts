import type { Message } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";

// ZigAutoReply が使う依存。
type ZigAutoReplyDeps = Pick<CoreDeps, "config" | "db" | "log" | "client">;

export function isZigTrigger(content: string): boolean {
  const normalized = content.trim().toLowerCase();
  return normalized === "zig" || normalized === ".zig";
}

export async function handleZigAutoReply(message: Message, ctx: ZigAutoReplyDeps): Promise<boolean> {
  if (!message.guild || message.guild.id !== ctx.config.GUILD_ID) return false;
  if (message.author.bot || message.author.id === ctx.client.user?.id || message.webhookId || message.system) return false;
  if (!isZigTrigger(message.content)) return false;
  if (!message.channel.isTextBased() || message.channel.isDMBased()) return false;

  await message.channel.send({
    content: `zig←うおｗ\n${ctx.config.ZIG_MESSAGE_LINK}`,
    allowedMentions: { parse: [] },
  });
  return true;
}
