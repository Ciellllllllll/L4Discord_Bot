import { randomUUID } from "node:crypto";
import type { CoreDeps } from "../../core/deps.js";
import { nowIso } from "../../core/db/nowIso.js";
import { parsePanelState, serializePanelState, type PanelMessageState } from "./panelState.js";

export type PanelMessageRow = {
  id: string;
  message_id: string;
  channel_id: string;
  data: PanelMessageState;
};

export async function ensurePanelMessageRow(
  ctx: Pick<CoreDeps, "db">,
  guildId: string,
  kind: string,
  channelId: string,
): Promise<PanelMessageRow> {
  const existing = await findPanelMessageRow(ctx, guildId, kind);
  if (existing) {
    return {
      id: existing.id,
      message_id: existing.message_id,
      channel_id: existing.channel_id,
      data: parsePanelState(existing.data),
    };
  }
  const pending = createPendingPanelState();
  const id = await insertPanelMessageRow(ctx, guildId, kind, channelId, pending);
  return { id, message_id: "", channel_id: channelId, data: pending };
}

// 常設パネル: まだ Discord へ投稿していない状態を作る。
export function createPendingPanelState(): PanelMessageState {
  return { ui_version: "0.0.0", status: "pending" };
}

// 常設パネル: サーバーと種類から、保存済みの投稿を1件探す。
export async function findPanelMessageRow(ctx: Pick<CoreDeps, "db">, guildId: string, kind: string) {
  return ctx.db
    .selectFrom("panel_messages")
    .selectAll()
    .where("guild_id", "=", guildId)
    .where("panel_kind", "=", kind)
    .executeTakeFirst();
}

// 常設パネル: 指定した種類の保存済み投稿を一覧にする。
export async function listPanelMessageRows(ctx: Pick<CoreDeps, "db">, guildId: string, kinds: readonly string[]) {
  return ctx.db
    .selectFrom("panel_messages")
    .selectAll()
    .where("guild_id", "=", guildId)
    .where("panel_kind", "in", [...kinds])
    .execute();
}

// 常設パネル: 投稿前の行を追加し、その ID を返す。
export async function insertPanelMessageRow(
  ctx: Pick<CoreDeps, "db">,
  guildId: string,
  kind: string,
  channelId: string,
  data: PanelMessageState,
): Promise<string> {
  const id = randomUUID();
  await ctx.db
    .insertInto("panel_messages")
    .values({
      id,
      guild_id: guildId,
      panel_kind: kind,
      channel_id: channelId,
      message_id: "",
      data: JSON.stringify(serializePanelState(data)) as unknown as Record<string, unknown>,
      created_at: nowIso() as unknown as Date,
    })
    .execute();
  return id;
}

export async function savePanelMessageRow(
  ctx: Pick<CoreDeps, "db">,
  rowId: string,
  channelId: string,
  messageId: string,
  data: PanelMessageState,
): Promise<void> {
  await ctx.db
    .updateTable("panel_messages")
    .set({
      channel_id: channelId,
      message_id: messageId,
      data: JSON.stringify(serializePanelState(data)) as unknown as Record<string, unknown>,
    })
    .where("id", "=", rowId)
    .execute();
}

export async function deletePanelMessageRow(ctx: Pick<CoreDeps, "db">, rowId: string): Promise<void> {
  await ctx.db.deleteFrom("panel_messages").where("id", "=", rowId).execute();
}
