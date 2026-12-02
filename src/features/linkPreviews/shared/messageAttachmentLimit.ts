import type { Message } from "discord.js";
import { youtubeAttachmentSizeLimitForPremiumTier } from "../youtube/youtubeMediaAttachment.js";

// 投稿先サーバーのブースト段階から、添付できる大きさの上限を求める。
export function attachmentSizeLimitForMessage(message: Message): number {
  return youtubeAttachmentSizeLimitForPremiumTier(message.guild?.premiumTier);
}
