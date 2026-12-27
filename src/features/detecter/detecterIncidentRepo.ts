import { randomUUID } from "node:crypto";
import type { PgQueryable } from "../../core/db/postgres.js";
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

// 対象期間内のユーザーへのタイムアウト処罰件数を取得する。
// created_at は環境により text と timestamptz の両方があるため、timestamptz へ揃えて比較する。
export async function queryUserTimeoutIncidentCountInRange(
  mainPgPool: PgQueryable,
  params: { guildId: string; userId: string; startIso: string; endIso: string },
): Promise<string | undefined> {
  const timeoutRes = await mainPgPool.query<{ cnt: string }>(
    `
      SELECT COUNT(*)::text AS cnt
      FROM detecter_incidents
      WHERE guild_id = $1
        AND target_id = $2
        AND action_type = 'timeout'
        AND created_at::timestamptz >= $3::timestamptz
        AND created_at::timestamptz < $4::timestamptz
    `,
    [params.guildId, params.userId, params.startIso, params.endIso],
  );
  return timeoutRes.rows[0]?.cnt;
}
