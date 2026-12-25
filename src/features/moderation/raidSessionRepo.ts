import type { Kysely } from "kysely";
import type { AutomoderationDatabase, RaidSessionPhase } from "../../core/db/types.js";
import type { RaidPermissionSnapshot } from "./raidPermissions.js";

export type RaidSession = {
  guildId: string;
  phase: RaidSessionPhase;
  startedAt: Date;
  startedBy: string | null;
  invitesWerePaused: boolean;
  permissionSnapshot: RaidPermissionSnapshot;
};

// ギルドの Raidモードセッションを DB から取得する。
export async function getRaidSession(
  automodDb: Kysely<AutomoderationDatabase>,
  guildId: string,
): Promise<RaidSession | null> {
  const row = await automodDb
    .selectFrom("raid_sessions")
    .selectAll()
    .where("guild_id", "=", guildId)
    .executeTakeFirst();

  if (!row) {
    return null;
  }

  return {
    guildId: row.guild_id,
    phase: row.phase,
    startedAt: row.started_at,
    startedBy: row.started_by,
    invitesWerePaused: row.invites_were_paused,
    permissionSnapshot: row.permission_snapshot as unknown as RaidPermissionSnapshot,
  };
}

// Raidモードセッションを DB へ新規保存または更新する。
export async function upsertRaidSession(
  automodDb: Kysely<AutomoderationDatabase>,
  session: RaidSession,
): Promise<void> {
  const serializedSnapshot = JSON.stringify(session.permissionSnapshot) as unknown as Record<string, unknown>;

  await automodDb
    .insertInto("raid_sessions")
    .values({
      guild_id: session.guildId,
      phase: session.phase,
      started_at: session.startedAt,
      started_by: session.startedBy,
      invites_were_paused: session.invitesWerePaused,
      permission_snapshot: serializedSnapshot,
    })
    .onConflict((oc) =>
      oc.column("guild_id").doUpdateSet({
        phase: session.phase,
        started_at: session.startedAt,
        started_by: session.startedBy,
        invites_were_paused: session.invitesWerePaused,
        permission_snapshot: serializedSnapshot,
      }),
    )
    .execute();
}

// Raidモードセッションの phase と復元用スナップショットを更新する。
export async function updateRaidSessionState(
  automodDb: Kysely<AutomoderationDatabase>,
  guildId: string,
  phase: RaidSessionPhase,
  permissionSnapshot: RaidPermissionSnapshot,
): Promise<void> {
  const serializedSnapshot = JSON.stringify(permissionSnapshot) as unknown as Record<string, unknown>;

  await automodDb
    .updateTable("raid_sessions")
    .set({
      phase,
      permission_snapshot: serializedSnapshot,
    })
    .where("guild_id", "=", guildId)
    .execute();
}

// 復元完了後に Raidモードセッションを DB から削除する。
export async function deleteRaidSession(
  automodDb: Kysely<AutomoderationDatabase>,
  guildId: string,
): Promise<void> {
  await automodDb
    .deleteFrom("raid_sessions")
    .where("guild_id", "=", guildId)
    .execute();
}
