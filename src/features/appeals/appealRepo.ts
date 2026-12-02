import { randomUUID } from "node:crypto";
import type { CoreDeps } from "../../core/deps.js";
import { nowIso } from "../../core/db/nowIso.js";
import type { AppealsRow } from "../../core/db/types.js";
import type { PendingAppealStartCtx } from "./appealPending.js";
import { safeText } from "./appealText.js";

// 異議申し立ての保存と検索。

export async function createAppealRecord(
  ctx: Pick<CoreDeps, "ticketDb">,
  pending: PendingAppealStartCtx,
  appealReason: string,
): Promise<{ id: string; code: string }> {
  const id = randomUUID();
  const code = `AP-${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
  await ctx.ticketDb
    .insertInto("appeals")
    .values({
      id,
      code,
      guild_id: pending.guildId,
      user_id: pending.userId,
      punishment_type: safeText(pending.punishmentType, "unknown"),
      punishment_reason: safeText(pending.punishmentReason, "-"),
      timeout_start: pending.timeoutStart,
      timeout_end: pending.timeoutEnd,
      status: "pending",
      appeal_reason: safeText(appealReason, "-"),
      detecter_incident_id: pending.detecterIncidentId,
      created_at: nowIso() as unknown as Date,
      updated_at: nowIso() as unknown as Date,
      reviewer_id: null,
      review_note: null,
      review_message_id: null,
    })
    .execute();
  return { id, code };
}

export async function getAppealById(ctx: Pick<CoreDeps, "ticketDb">, appealId: string): Promise<AppealsRow | undefined> {
  const row = await ctx.ticketDb.selectFrom("appeals").selectAll().where("id", "=", appealId).executeTakeFirst();
  return row;
}

/** 保留審査スレッド内で !reply するためのルックアップ */
export async function getAppealHoldByThreadId(ctx: Pick<CoreDeps, "ticketDb">, threadId: string): Promise<AppealsRow | undefined> {
  const row = await ctx.ticketDb
    .selectFrom("appeals")
    .selectAll()
    .where("hold_thread_id", "=", threadId)
    .where("status", "=", "hold")
    .executeTakeFirst();
  return row;
}

export async function patchAppeal(
  ctx: Pick<CoreDeps, "ticketDb">,
  appealId: string,
  patch: Partial<{
    status: string;
    reviewer_id: string | null;
    review_note: string | null;
    review_message_id: string | null;
    hold_thread_id: string | null;
  }>,
): Promise<void> {
  await ctx.ticketDb
    .updateTable("appeals")
    .set({ ...patch, updated_at: nowIso() as unknown as Date })
    .where("id", "=", appealId)
    .execute();
}
