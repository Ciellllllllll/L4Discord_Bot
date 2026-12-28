import type { CoreDeps } from "../../core/deps.js";
import {
  cancelModmailIntakeRow,
  closeModmailTicketRow,
  consumeModmailIntakeRow,
  deleteModmailRowById,
  findActiveIntakeByUser,
  findAnyOpenModmailByUser,
  findModmailTicketRowById,
  findOpenModmailByGuildUser,
  findOpenModmailByThreadId,
  hasActiveIntakeByGuildUser,
  upsertModmailIntakeRow,
  type ModmailThreadRow,
} from "./modmailRepository.js";

export async function upsertModmailIntake(ctx: Pick<CoreDeps, "ticketDb">, guildId: string, userId: string): Promise<void> {
  await upsertModmailIntakeRow(ctx.ticketDb, guildId, userId);
}

export async function consumeModmailIntake(ctx: Pick<CoreDeps, "ticketDb">, guildId: string, userId: string): Promise<void> {
  await consumeModmailIntakeRow(ctx.ticketDb, guildId, userId);
}

export async function cancelModmailIntake(ctx: Pick<CoreDeps, "ticketDb">, guildId: string, userId: string): Promise<boolean> {
  return cancelModmailIntakeRow(ctx.ticketDb, guildId, userId);
}

export async function activeIntakeByGuildUser(ctx: Pick<CoreDeps, "ticketDb">, guildId: string, userId: string): Promise<boolean> {
  return hasActiveIntakeByGuildUser(ctx.ticketDb, guildId, userId);
}

export async function activeIntakeByUser(ctx: Pick<CoreDeps, "ticketDb">, userId: string): Promise<{ guild_id: string } | null> {
  return findActiveIntakeByUser(ctx.ticketDb, userId);
}

export async function getOpenModmailByThreadId(ctx: Pick<CoreDeps, "ticketDb">, threadId: string): Promise<ModmailThreadRow | undefined> {
  return findOpenModmailByThreadId(ctx.ticketDb, threadId);
}

export async function openModmailByGuildUser(
  ctx: Pick<CoreDeps, "ticketDb">,
  guildId: string,
  userId: string,
): Promise<ModmailThreadRow | undefined> {
  return findOpenModmailByGuildUser(ctx.ticketDb, guildId, userId);
}

export async function anyOpenModmailByUser(ctx: Pick<CoreDeps, "ticketDb">, userId: string): Promise<ModmailThreadRow | undefined> {
  return findAnyOpenModmailByUser(ctx.ticketDb, userId);
}

export async function getModmailTicketRow(ctx: Pick<CoreDeps, "ticketDb">, id: string): Promise<ModmailThreadRow | undefined> {
  return findModmailTicketRowById(ctx.ticketDb, id);
}

export async function closeModmailTicketInDb(
  ctx: Pick<CoreDeps, "ticketDb">,
  ticketId: string,
  closerId: string,
  reason: string,
): Promise<{ ok: boolean; closedAt?: string }> {
  return closeModmailTicketRow(ctx.ticketDb, ticketId, closerId, reason);
}

export async function deleteModmailSkeletonBestEffort(
  ctx: Pick<CoreDeps, "ticketDb" | "log">,
  modmailId: string,
  threadId?: string,
): Promise<void> {
  await deleteModmailRowById(ctx.ticketDb, modmailId).catch((err) => {
    ctx.log.warn({ err, modmailId, threadId }, "modmail DB skeleton compensation delete failed");
  });
}
