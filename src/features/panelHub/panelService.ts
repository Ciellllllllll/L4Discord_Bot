import type { Guild } from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { getGuildSettingsData, updateGuildSettingsData } from "../../core/guildSettings.js";
import { reconcileReactionRoleEntriesOnly, reconcileReactionRoleAdminPanel } from "../reactionRoles/reactionRoleService.js";
import { buildMessageLogPanelPayload, messageLogPanelMessageMatches } from "./adminPanelsPayload.js";
import {
  LEGACY_PANEL_KIND_ADMIN_HUB,
  LEGACY_PANEL_KIND_USER_HUB,
  PANEL_KIND_AI_QUERY_HISTORY,
  PANEL_KIND_AUTOMOD,
  PANEL_KIND_MESSAGE_LOG_PANEL,
  PANEL_KIND_REACTION_ROLE_ADMIN,
  PANEL_KIND_REMINDER_HUB,
  PANEL_KIND_USER_CONTACT_PANEL,
  PANEL_KIND_VC_CREATOR,
} from "../panels/constants.js";
import { tryDeleteBotPanelMessage } from "../panels/panelDiscordOps.js";
import {
  createPendingPanelState,
  deletePanelMessageRow,
  insertPanelMessageRow,
  listPanelMessageRows,
  savePanelMessageRow,
} from "../panels/panelMessageStore.js";
import { reconcileStaticPanelMessage } from "../panels/panelReconcileStatic.js";
import { reconcileAiHistoryAdminPanel } from "../ai/aiHistoryAdminPanel.js";
import {
  buildReminderHubPanelPayload,
  reminderHubPanelMessageMatches,
} from "../reminders/reminderHubPayload.js";
import { reconcileAutoModPanel } from "../moderation/autoModerationPanel.js";
import { reconcileVcCreatorPanel } from "../vc/vcCreatorPanel.js";
import { buildUserContactPanelPayload, userContactPanelMessageMatches } from "../panels/userPanelsPayload.js";

// PanelHub が使う依存。
type PanelHubDeps = Pick<CoreDeps, "config" | "db" | "log" | "client" | "aiHistoryDb" | "automodDb">;

const MANAGED_PANEL_KINDS = [
  PANEL_KIND_VC_CREATOR,
  PANEL_KIND_REACTION_ROLE_ADMIN,
  PANEL_KIND_MESSAGE_LOG_PANEL,
  PANEL_KIND_AI_QUERY_HISTORY,
  PANEL_KIND_REMINDER_HUB,
  PANEL_KIND_AUTOMOD,
  PANEL_KIND_USER_CONTACT_PANEL,
] as const;
const LEGACY_HUB_KINDS = [LEGACY_PANEL_KIND_ADMIN_HUB, LEGACY_PANEL_KIND_USER_HUB] as const;

type ExpectedPanel = { kind: string; channelId: string };

function panelChannelIds(settings: Awaited<ReturnType<typeof getGuildSettingsData>>): {
  admin?: string;
  vc?: string;
  modmail?: string;
} {
  const pc = settings.panel_channels;
  const a = pc?.admin_channel_id?.trim();
  const legacyUser = pc?.user_channel_id?.trim();
  const vcRaw = pc?.vc_channel_id?.trim() ?? legacyUser;
  const mmRaw = pc?.modmail_channel_id?.trim() ?? legacyUser;
  return {
    admin: a && /^\d+$/.test(a) ? a : undefined,
    vc: vcRaw && /^\d+$/.test(vcRaw) ? vcRaw : undefined,
    modmail: mmRaw && /^\d+$/.test(mmRaw) ? mmRaw : undefined,
  };
}

// guild_settings の panel_channels から、設置する常設パネルの種類と投稿先の一覧を作る。
function buildExpectedPanels(settings: Awaited<ReturnType<typeof getGuildSettingsData>>): ExpectedPanel[] {
  const out: ExpectedPanel[] = [];
  const { admin, vc, modmail } = panelChannelIds(settings);
  if (admin) {
    out.push({ kind: PANEL_KIND_REACTION_ROLE_ADMIN, channelId: admin });
    out.push({ kind: PANEL_KIND_MESSAGE_LOG_PANEL, channelId: admin });
    out.push({ kind: PANEL_KIND_AI_QUERY_HISTORY, channelId: admin });
    out.push({ kind: PANEL_KIND_REMINDER_HUB, channelId: admin });
    out.push({ kind: PANEL_KIND_AUTOMOD, channelId: admin });
  }
  if (vc) {
    out.push({ kind: PANEL_KIND_VC_CREATOR, channelId: vc });
  }
  if (modmail) {
    out.push({ kind: PANEL_KIND_USER_CONTACT_PANEL, channelId: modmail });
  }
  return out;
}

async function cleanupLegacyHubRows(ctx: PanelHubDeps, guild: Guild): Promise<void> {
  const legacy = await listPanelMessageRows(ctx, guild.id, LEGACY_HUB_KINDS);
  for (const row of legacy) {
    if (row.message_id) {
      await tryDeleteBotPanelMessage(ctx, guild, row.channel_id, row.message_id);
    }
    await deletePanelMessageRow(ctx, row.id);
  }
}

export async function reconcilePanelsForGuild(ctx: PanelHubDeps, guildId: string): Promise<void> {
  const guild = await ctx.client.guilds.fetch(guildId).catch(() => null);
  if (!guild) throw new Error(`target guild unavailable for panel reconciliation: ${guildId}`);

  await cleanupLegacyHubRows(ctx, guild);

  const expected = buildExpectedPanels(await getGuildSettingsData(ctx.db, guildId));
  const expectedKinds = new Set(expected.map((e) => e.kind));

  const tracked = await listPanelMessageRows(ctx, guildId, MANAGED_PANEL_KINDS);

  for (const row of tracked) {
    if (expectedKinds.has(row.panel_kind)) continue;
    if (row.message_id) {
      await tryDeleteBotPanelMessage(ctx, guild, row.channel_id, row.message_id);
    }
    await deletePanelMessageRow(ctx, row.id);
  }

  const failedPanels: string[] = [];
  const reconcilePanel = async (kind: string, operation: () => Promise<boolean>): Promise<void> => {
    try {
      if (!await operation()) failedPanels.push(kind);
    } catch (err) {
      failedPanels.push(kind);
      ctx.log.error({ err, guildId, panelKind: kind }, "panel reconciliation failed");
    }
  };

  for (const exp of expected) {
    if (exp.kind === PANEL_KIND_VC_CREATOR) {
      await reconcilePanel(exp.kind, () => reconcileVcCreatorPanel(ctx, guild, exp.channelId));
    } else if (exp.kind === PANEL_KIND_REACTION_ROLE_ADMIN) {
      await reconcilePanel(exp.kind, () => reconcileReactionRoleAdminPanel(ctx, guild, exp.channelId));
    } else if (exp.kind === PANEL_KIND_MESSAGE_LOG_PANEL) {
      await reconcilePanel(exp.kind, () => reconcileStaticPanelMessage(
        ctx,
        guild,
        exp.channelId,
        exp.kind,
        messageLogPanelMessageMatches,
        buildMessageLogPanelPayload,
        "message_log_panel",
      ));
    } else if (exp.kind === PANEL_KIND_AI_QUERY_HISTORY) {
      await reconcilePanel(exp.kind, () => reconcileAiHistoryAdminPanel(ctx, guild, exp.channelId));
    } else if (exp.kind === PANEL_KIND_REMINDER_HUB) {
      await reconcilePanel(exp.kind, () => reconcileStaticPanelMessage(
        ctx,
        guild,
        exp.channelId,
        exp.kind,
        reminderHubPanelMessageMatches,
        buildReminderHubPanelPayload,
        "reminder_hub",
      ));
    } else if (exp.kind === PANEL_KIND_AUTOMOD) {
      await reconcilePanel(exp.kind, () => reconcileAutoModPanel(ctx, guild, exp.channelId));
    } else if (exp.kind === PANEL_KIND_USER_CONTACT_PANEL) {
      await reconcilePanel(exp.kind, () => reconcileStaticPanelMessage(
        ctx,
        guild,
        exp.channelId,
        exp.kind,
        userContactPanelMessageMatches,
        buildUserContactPanelPayload,
        "user_contact_panel",
      ));
    }
  }

  failedPanels.push(...await reconcileReactionRoleEntriesOnly(ctx, guild));
  if (failedPanels.length > 0) {
    const err = Object.assign(new Error("one or more panels failed to reconcile"), { failedComponents: failedPanels });
    throw err;
  }
}

// 現在の guild_settings を読み、Discord 上の常設パネル投稿を削除して DB を pending に戻したうえで reconcile。
// !Setup 保存直後および !Reload で利用。

export async function resetPanelMessagesAndReconcile(ctx: PanelHubDeps, guildId: string): Promise<void> {
  const guild = await ctx.client.guilds.fetch(guildId).catch(() => null);
  const settings = await getGuildSettingsData(ctx.db, guildId);
  const pairMap = new Map(buildExpectedPanels(settings).map((panel) => [panel.kind, panel.channelId]));

  if (guild) {
    for (const row of await listPanelMessageRows(ctx, guildId, MANAGED_PANEL_KINDS)) {
      if (row.message_id) {
        await tryDeleteBotPanelMessage(ctx, guild, row.channel_id, row.message_id);
      }
    }
  }

  // Discord の投稿を消している間に行が変わることがあるので、更新の直前にまとめて読み直す。
  const currentRows = await listPanelMessageRows(ctx, guildId, MANAGED_PANEL_KINDS);
  const rowsByKind = new Map(currentRows.map((row) => [row.panel_kind, row]));
  const pending = createPendingPanelState();

  for (const kind of [...MANAGED_PANEL_KINDS]) {
    const ch = pairMap.get(kind);
    const existing = rowsByKind.get(kind);
    if (ch) {
      if (existing) {
        await savePanelMessageRow(ctx, existing.id, ch, "", pending);
      } else {
        await insertPanelMessageRow(ctx, guildId, kind, ch, pending);
      }
    } else if (existing) {
      await deletePanelMessageRow(ctx, existing.id);
    }
  }

  await reconcilePanelsForGuild(ctx, guildId);
}

// !Setup 完了時: ADMIN / VC / Modmail チャンネルを保存し、常設 UI を同期

export async function savePanelChannelsAndReconcile(
  ctx: PanelHubDeps,
  guildId: string,
  adminChannelId: string,
  vcChannelId: string,
  modmailChannelId: string,
): Promise<void> {
  await updateGuildSettingsData(ctx.db, guildId, (current) => {
    const { ui_destinations: _legacyUi, ...rest } =
      current as typeof current & { ui_destinations?: unknown };
    void _legacyUi;
    return {
      ...rest,
      panel_channels: {
        admin_channel_id: adminChannelId,
        vc_channel_id: vcChannelId,
        modmail_channel_id: modmailChannelId,
      },
    };
  });

  await resetPanelMessagesAndReconcile(ctx, guildId);
}

// !Reload: チャンネル ID は変えずに UI を再送・再接続（pending 化して reconcile）

export async function reloadPanelsFromGuildSettings(ctx: PanelHubDeps, guildId: string): Promise<{
  ok: boolean;
  reason?: "no_channels";
}> {
  const settings = await getGuildSettingsData(ctx.db, guildId);
  const { admin, vc, modmail } = panelChannelIds(settings);
  if (!admin && !vc && !modmail) {
    return { ok: false, reason: "no_channels" };
  }
  await resetPanelMessagesAndReconcile(ctx, guildId);
  return { ok: true };
}
