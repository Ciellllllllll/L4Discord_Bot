import { AttachmentBuilder, type Guild } from "discord.js";
import type { ComponentCardsPayload } from "../../core/componentCard.js";
import { renderWrappedShareImage } from "./wrappedShareImage.js";
import type { WrappedDeps, WrappedSummary } from "./wrappedTypes.js";
import { buildWrappedImageSharePayload, buildWrappedSharePayload } from "./wrappedUi.js";

const AVATAR_TIMEOUT_MS = 3_000;

export type WrappedShareMessage = ComponentCardsPayload & { files?: AttachmentBuilder[] };

// アイコンは飾りなので、取得できなくても画像作成は続ける。
async function fetchAvatar(avatarUrl: string): Promise<Buffer | null> {
  try {
    const response = await fetch(avatarUrl, { signal: AbortSignal.timeout(AVATAR_TIMEOUT_MS) });
    return response.ok ? Buffer.from(await response.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

// 画像ではメンションが名前に変わらないため、先に表示名を調べる。退出済みなら null を返す。
async function findPartnerName(guild: Guild | null, summary: WrappedSummary): Promise<string | null> {
  const partnerId = summary.topVoicePartners[0]?.key ?? summary.topSocialPartners[0]?.key;
  if (!guild || !partnerId) {
    return null;
  }
  const member = await guild.members.fetch(partnerId).catch(() => null);
  return member?.displayName ?? null;
}

// シェア用の投稿を作る。画像を作れなかったときは、従来の文字カードに切り替える。
export async function buildWrappedShareMessage(
  deps: Pick<WrappedDeps, "log">,
  params: { guild: Guild | null; summary: WrappedSummary; avatarUrl: string; canAttachFiles: boolean },
): Promise<WrappedShareMessage> {
  const { summary } = params;
  // 添付の権限が無いチャンネルでは画像の投稿ごと失敗するため、文字カードを使う
  if (!params.canAttachFiles) {
    return buildWrappedSharePayload(summary);
  }
  try {
    const [avatar, partnerName] = await Promise.all([
      fetchAvatar(params.avatarUrl),
      findPartnerName(params.guild, summary),
    ]);
    const image = await renderWrappedShareImage(summary, { avatar, partnerName });
    const fileName = `wrapped-${summary.year}.png`;
    return {
      ...buildWrappedImageSharePayload(summary, `attachment://${fileName}`),
      files: [new AttachmentBuilder(image, { name: fileName })],
    };
  } catch (err) {
    deps.log.warn({ err, userId: summary.userId, year: summary.year }, "wrapped share image failed");
    return buildWrappedSharePayload(summary);
  }
}
