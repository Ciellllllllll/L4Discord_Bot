import { PermissionFlagsBits, type Message } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { getMergedAutoModSettings } from "./autoModerationSettings.js";
import type { AutoModSettings } from "./autoModerationTypes.js";

const userMessageTimes = new Map<string, number[]>();
const noticeTimers = new Set<NodeJS.Timeout>();

// 自動モデレーション: 終了時に、違反通知の自動削除タイマーを止める。
export function stopAutoModerationTimers(): void {
  for (const timer of noticeTimers) {
    clearTimeout(timer);
  }
  noticeTimers.clear();
}

function parseMessageTokens(content: string): { links: string[]; hasInvite: boolean } {
  const text = String(content || "");
  const links = [...text.matchAll(/https?:\/\/\S+/gi)].map((m) => m[0]!);
  const hasInvite = /discord\.gg\//i.test(text) || /discord\.com\/invite\//i.test(text);
  return { links, hasInvite };
}

function trackSpam(guildId: string, userId: string): number[] {
  const key = `${guildId}:${userId}`;
  const now = Date.now();
  if (!userMessageTimes.has(key)) {
    userMessageTimes.set(key, []);
  }
  const arr = userMessageTimes.get(key)!;
  arr.push(now);
  return arr;
}

type AutoModerationMessageDeps = Pick<CoreDeps, "config" | "automodDb" | "client">;

async function handleViolation(message: Message, reason: string, settings: AutoModSettings, ctx: AutoModerationMessageDeps): Promise<void> {
  await message.delete().catch(() => undefined);

  if (settings.timeoutSec > 0 && message.member?.moderatable) {
    await message.member.timeout(settings.timeoutSec * 1000, reason).catch(() => undefined);
  }

  const replyCh = message.channel;
  const notice =
    replyCh.isTextBased() && !replyCh.isDMBased()
      ? await replyCh
          .send({
            content: `${message.author} AutoMod: ${reason}`,
            allowedMentions: { parse: [] },
          })
          .catch(() => null)
      : null;

  if (notice) {
    const timer = setTimeout(() => {
      noticeTimers.delete(timer);
      void notice.delete().catch(() => undefined);
    }, 8000);
    noticeTimers.add(timer);
  }

  const logId = settings.modlogChannelId.trim();
  if (logId && /^\d+$/.test(logId)) {
    const ch =
      ctx.client.channels.cache.get(logId) ?? (await ctx.client.channels.fetch(logId).catch(() => null));
    if (ch?.isTextBased() && !ch.isDMBased()) {
      await ch
        .send({
          content: `[AutoMod] ${message.author.tag} (${message.author.id}) - ${reason}\nmessage: ${String(message.content || "").slice(0, 1000)}`,
          allowedMentions: { parse: [] },
        })
        .catch(() => undefined);
    }
  }
}

// ギルドメッセージの自動モデレーション（DiscordBOTv2 AutoModeration.js と同順序）
// 違反として処理したときは true を返し、呼び出し側は後続の処理を止める。

export async function handleAutoModerationMessage(message: Message, ctx: AutoModerationMessageDeps): Promise<boolean> {
  if (!message.guild || message.author.bot) return false;
  if (message.guild.id !== ctx.config.GUILD_ID) return false;

  const settings = await getMergedAutoModSettings(ctx, message.guild.id);
  if (!settings.enabled) return false;

  if (message.member?.permissions.has(PermissionFlagsBits.ManageMessages)) return false;

  const { links, hasInvite } = parseMessageTokens(message.content);

  if (settings.inviteBlock && hasInvite) {
    await handleViolation(message, "Invite link blocked by AutoMod", settings, ctx);
    return true;
  }

  if (settings.linkBlock && links.length > 0) {
    await handleViolation(message, "External link blocked by AutoMod", settings, ctx);
    return true;
  }

  if (settings.spamBlock) {
    const times = trackSpam(message.guild.id, message.author.id);
    const cutoff = Date.now() - settings.spamWindowSec * 1000;
    while (times.length > 0 && times[0]! < cutoff) {
      times.shift();
    }

    if (times.length >= settings.spamThreshold) {
      await handleViolation(
        message,
        `Spam detected (${times.length}/${settings.spamThreshold})`,
        settings,
        ctx,
      );
      times.length = 0;
      return true;
    }
  }
  return false;
}
