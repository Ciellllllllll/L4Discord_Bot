import { randomUUID } from "node:crypto";
import type { CoreDeps } from "../../core/deps.js";
import { nowIso } from "../../core/db/nowIso.js";

// 処罰の検知記録を保存する。
export async function insertDetecterIncident(
  ctx: Pick<CoreDeps, "db">,
  incident: {
    guildId: string;
    auditEntryId: string;
    executorId: string;
    targetId: string;
    actionType: string;
    reason: string;
  },
): Promise<{ id: string } | undefined> {
  return ctx.db
    .insertInto("detecter_incidents")
    .values({
      id: randomUUID(),
      guild_id: incident.guildId,
      audit_entry_id: incident.auditEntryId,
      executor_id: incident.executorId,
      target_id: incident.targetId,
      action_type: incident.actionType,
      reason: incident.reason,
      appeal_ticket_id: null,
      created_at: nowIso() as unknown as Date,
    })
    .returning("id")
    .executeTakeFirst();
}

// 処罰の検知記録に、その処罰への異議申し立てを結び付ける。
export async function linkAppealToDetecterIncident(
  ctx: Pick<CoreDeps, "db">,
  incidentId: string,
  appealId: string,
): Promise<void> {
  await ctx.db
    .updateTable("detecter_incidents")
    .set({ appeal_ticket_id: appealId })
    .where("id", "=", incidentId)
    .execute();
}
