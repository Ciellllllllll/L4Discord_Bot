import { randomUUID } from "node:crypto";
import { sql, type Selectable } from "kysely";
import type { CoreDeps } from "../../core/deps.js";
import { nowIso } from "../../core/db/nowIso.js";
import type { AppealsRow } from "../../core/db/types.js";
import type { PendingAppealStartCtx } from "./appealPending.js";
import { safeText } from "./appealText.js";

// 異議申し立ての保存と検索。

export type AppealRow = Selectable<AppealsRow>;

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
      created_at: nowIso(),
      updated_at: nowIso(),
      reviewer_id: null,
      review_note: null,
      review_message_id: null,
    })
    .execute();
  return { id, code };
}

export async function getAppealById(ctx: Pick<CoreDeps, "ticketDb">, appealId: string): Promise<AppealRow | undefined> {
  const row = await ctx.ticketDb.selectFrom("appeals").selectAll().where("id", "=", appealId).executeTakeFirst();
  return row;
}

/** 保留審査スレッド内で !reply するためのルックアップ */
export async function getAppealHoldByThreadId(ctx: Pick<CoreDeps, "ticketDb">, threadId: string): Promise<AppealRow | undefined> {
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
    appeal_reason: string | null;
  }>,
): Promise<void> {
  await ctx.ticketDb
    .updateTable("appeals")
    .set({ ...patch, updated_at: nowIso() })
    .where("id", "=", appealId)
    .execute();
}

export type AppealUsageCountRow = {
  user_id: string;
  count: string;
  last_at: string | null;
};

// ギルド内の異議申し立て件数と最終利用日時をユーザー別に集計する。
export async function listAppealUsageCountsByGuild(
  ctx: Pick<CoreDeps, "ticketDb">,
  guildId: string,
): Promise<AppealUsageCountRow[]> {
  return (await ctx.ticketDb
    .selectFrom("appeals")
    .select([
      "user_id",
      sql<string>`cast(count(*) as text)`.as("count"),
      sql<string | null>`max(created_at)`.as("last_at"),
    ])
    .where("guild_id", "=", guildId)
    .groupBy("user_id")
    .execute()) as AppealUsageCountRow[];
}
