import { PermissionFlagsBits, RESTJSONErrorCodes, type Message } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { TtlStore } from "../../core/ttlStore.js";
import { getMergedAutoModSettings } from "./autoModerationSettings.js";
import type { AutoModSettings } from "./autoModerationTypes.js";

// 連投判定の窓（既定8秒）を過ぎた記録は判定に使わない。記録が増え続けないよう、十分な余裕を持たせた1日で期限切れにする。
const SPAM_RECORD_TTL_MS = 24 * 60 * 60 * 1000;
const userMessageTimes = new TtlStore<number[]>(SPAM_RECORD_TTL_MS, () => Date.now());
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
  const times = userMessageTimes.get(key) ?? [];
  times.push(now);
  userMessageTimes.set(key, times);
  return times;
}

type AutoModerationMessageDeps = Pick<CoreDeps, "config" | "automodDb" | "client" | "log">;

// 削除とタイムアウトの結果は、真偽値だと成功と対象外・失敗の区別が付かなくなるため、
// モデレーションログの文面へそのまま対応できる状態で持つ。
type DeleteResult = "deleted" | "alreadyDeleted" | "failed";
type TimeoutResult = "timedOut" | "notModeratable" | "memberMissing" | "disabled" | "failed";

// 既に消えているメッセージへの削除エラーは、削除したい状態になっているので失敗として扱わない。
function isUnknownMessageError(err: unknown): boolean {
  return Number((err as { code?: unknown } | null)?.code) === RESTJSONErrorCodes.UnknownMessage;
}

// 状態を日本語の説明へ変える。分岐が増えたときに抜けがあると型で気付けるよう switch で網羅する。
function describeDeleteResult(result: DeleteResult): string {
  switch (result) {
    case "deleted":
      return "削除: 成功";
    case "alreadyDeleted":
      return "削除: 既に削除済み";
    case "failed":
      return "削除: 失敗";
  }
}

// ターゲットがモデレートできない場合と、メンバー情報自体が無い場合は原因が違うので分けて表示する。
function describeTimeoutResult(result: TimeoutResult): string {
  switch (result) {
    case "timedOut":
      return "タイムアウト: 成功";
    case "notModeratable":
      return "タイムアウト: 権限が足りず未実施";
    case "memberMissing":
      return "タイムアウト: メンバー情報が無く未実施";
    case "disabled":
      return "タイムアウト: 対象外（未設定）";
    case "failed":
      return "タイムアウト: 失敗";
  }
}

async function handleViolation(message: Message, reason: string, settings: AutoModSettings, ctx: AutoModerationMessageDeps): Promise<void> {
  const guildId = message.guild?.id ?? "";
  const userId = message.author.id;
  const messageId = message.id;

  let deleteResult: DeleteResult = "deleted";
  try {
    await message.delete();
  } catch (err) {
    if (isUnknownMessageError(err)) {
      deleteResult = "alreadyDeleted";
    } else {
      deleteResult = "failed";
      ctx.log.warn({ err, guildId, userId, messageId }, "automod: failed to delete violation message");
    }
  }

  let timeoutResult: TimeoutResult = "disabled";
  if (settings.timeoutSec > 0) {
    const member = message.member;
    if (!member) {
      timeoutResult = "memberMissing";
    } else if (!member.moderatable) {
      timeoutResult = "notModeratable";
    } else {
      try {
        await member.timeout(settings.timeoutSec * 1000, reason);
        timeoutResult = "timedOut";
      } catch (err) {
        timeoutResult = "failed";
        ctx.log.warn({ err, guildId, userId, messageId }, "automod: failed to time out violation member");
      }
    }
  }

  const replyCh = message.channel;
  const deleteFailedNote =
    deleteResult === "failed" ? "\n（メッセージの自動削除に失敗しました。モデレーターが確認してください）" : "";
  const notice =
    replyCh.isTextBased() && !replyCh.isDMBased()
      ? await replyCh
          .send({
            content: `${message.author} AutoMod: ${reason}${deleteFailedNote}`,
            allowedMentions: { parse: [] },
          })
          .catch((err) => {
            ctx.log.warn({ err, guildId, userId, messageId }, "automod: failed to send violation notice");
            return null;
          })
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
    let ch = ctx.client.channels.cache.get(logId);
    if (!ch) {
      const fetched = await ctx.client.channels.fetch(logId).catch((err) => {
        ctx.log.warn({ err, guildId, userId, messageId, channelId: logId }, "automod: failed to fetch modlog channel");
        return null;
      });
      ch = fetched ?? undefined;
    }
    if (ch?.isTextBased() && !ch.isDMBased()) {
      await ch
        .send({
          content:
            `[AutoMod] ${message.author.tag} (${message.author.id}) - ${reason}\n` +
            `${describeDeleteResult(deleteResult)} / ${describeTimeoutResult(timeoutResult)}\n` +
            `message: ${String(message.content || "").slice(0, 1000)}`,
          allowedMentions: { parse: [] },
        })
        .catch((err) => {
          ctx.log.warn({ err, guildId, userId, messageId, channelId: logId }, "automod: failed to send modlog entry");
        });
    }
  }
}

type AutoModerationMessageOptions = {
  // 編集では同じ本文を再検査しても連投の回数に数えない。
  isEdit?: boolean;
};

// ギルドメッセージの自動モデレーション（DiscordBOTv2 AutoModeration.js と同順序）
// 違反として処理したときは true を返し、呼び出し側は後続の処理を止める。
// 編集の検査（options.isEdit）では連投判定を行わず、リンクと招待だけを調べる。
export async function handleAutoModerationMessage(
  message: Message,
  ctx: AutoModerationMessageDeps,
  options: AutoModerationMessageOptions = {},
): Promise<boolean> {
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

  if (!options.isEdit && settings.spamBlock) {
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
