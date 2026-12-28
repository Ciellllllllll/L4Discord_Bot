// メモリ上のワンショット／排他（DiscordBOTv2 ModmailCog の Map/Set 相当）

import { TtlStore } from "../../core/ttlStore.js";

const CLEAN_MS = 60 * 1000;
const PENDING_MODMAIL_TICKET_MS = 30 * 60 * 1000;
// 返信ボタンからモーダルを開いた記録は、DM のボタンを消すためだけに使う。
// 期限切れ後もモーダルの送信自体はチケットの状態で判定するため、30分で消しても送信は続けられる。
const PENDING_USER_REPLY_BUTTON_MS = 30 * 60 * 1000;

export type PendingModmailTicketCtx = {
  createdAt: number;
  guildId: string;
  userId: string;
};

// Ticket.js `pendingModmailContexts` 相当（DM「チケットを作成」→モーダル）

export const pendingModmailTicketContexts = new Map<string, PendingModmailTicketCtx>();

export const replyAttachmentFired = new Set<string>();
export const userReplyFired = new Set<string>();
export const replyLocks = new Set<string>();

type PendingUserReplyRef = {
  channel_id: string;
  message_id: string;
  custom_id: string;
};
export const pendingUserReplyButtons = new TtlStore<PendingUserReplyRef>(
  PENDING_USER_REPLY_BUTTON_MS,
  () => Date.now(),
);

function cleanupPendingModmailTicketContexts(): void {
  const cutoff = Date.now() - PENDING_MODMAIL_TICKET_MS;
  for (const [key, value] of pendingModmailTicketContexts.entries()) {
    if (value.createdAt < cutoff) pendingModmailTicketContexts.delete(key);
  }
  pendingUserReplyButtons.sweep();
}

let cleanupTimer: NodeJS.Timeout | null = null;

// Modmail: 期限切れデータの定期削除を始める。すでに動いているときは何もしない。
export function startPendingModmailTicketCleanup(): void {
  if (cleanupTimer) {
    return;
  }
  cleanupTimer = setInterval(cleanupPendingModmailTicketContexts, CLEAN_MS);
  cleanupTimer.unref();
}

// Modmail: 期限切れデータの定期削除を止める。
export function stopPendingModmailTicketCleanup(): void {
  if (!cleanupTimer) {
    return;
  }
  clearInterval(cleanupTimer);
  cleanupTimer = null;
}
