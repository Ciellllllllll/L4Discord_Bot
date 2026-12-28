import {
  ActionRowBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type Guild,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { getCustomIdSuffix } from "../../core/parseCustomId.js";
import {
  ADMIN_CREATE_MODAL_ID,
  ADMIN_DELETE_SELECT_ID,
  ADMIN_EDIT_MODAL_PREFIX,
  ADMIN_EDIT_SELECT_ID,
  RR_MODAL_CHANNEL,
  RR_MODAL_DESCRIPTION,
  RR_MODAL_ROLES,
  RR_MODAL_TITLE,
} from "./reactionRoleConstants.js";
import {
  deleteEntryDiscordMessage,
  deleteEntryRow,
  extractChannelId,
  formatRolesForInput,
  getEntryByEntryId,
  insertEntry,
  makeEntryId,
  normalizeRoleLineEmojis,
  parseRoleLines,
  sendOrUpdateEntryMessage,
  truncateText,
  updateEntryRow,
  type ReactionRoleEntry,
} from "./reactionRoleService.js";
import { replyEphemeral } from "./reactionRoleInteractionReply.js";
import { canManageRoles, findDangerousRolesNotice, validateAssignableReactionRoles } from "./reactionRoleValidation.js";

// リアクションロールの管理 UI (セレクト・モーダル)。

export function buildEntrySelectRows(
  entries: ReactionRoleEntry[],
  customId: string,
  placeholder: string,
): ActionRowBuilder<StringSelectMenuBuilder>[] {
  const options = entries.slice(0, 25).map((entry) => ({
    label: truncateText(`${entry.title || "リアクションロール"} (${entry.entryId})`, 100),
    description: truncateText(`ch:${entry.channelId} roles:${entry.roles.length}`, 100),
    value: entry.entryId,
  }));
  const menu = new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(placeholder).addOptions(options);
  return [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)];
}

function parseEntryIdFromEditModal(customId: string): string | null {
  const rest = getCustomIdSuffix(customId, ADMIN_EDIT_MODAL_PREFIX);
  if (rest === null) {
    return null;
  }
  const entryId = rest.trim();
  return entryId || null;
}

function textInputPlaceholder(value: string, fallback: string): string {
  const text = String(value || "").trim() || fallback;
  return text.length <= 100 ? text : `${text.slice(0, 99)}…`;
}

export function showCreateModal(interaction: ButtonInteraction, defaultChannelId?: string): Promise<void> {
  const modal = new ModalBuilder().setCustomId(ADMIN_CREATE_MODAL_ID).setTitle("リアクションロール作成");

  const channelInput = new TextInputBuilder()
    .setCustomId(RR_MODAL_CHANNEL)
    .setLabel("送信先チャンネルID または #mention")
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setPlaceholder("123456789012345678");
  if (defaultChannelId) channelInput.setValue(defaultChannelId);

  const titleInput = new TextInputBuilder()
    .setCustomId(RR_MODAL_TITLE)
    .setLabel("タイトル")
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(256)
    .setPlaceholder("リアクションロール");

  const descriptionInput = new TextInputBuilder()
    .setCustomId(RR_MODAL_DESCRIPTION)
    .setLabel("説明 (任意)")
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(false)
    .setMaxLength(1000)
    .setPlaceholder("ボタンを押してロールを付与/解除します。");

  const rolesInput = new TextInputBuilder()
    .setCustomId(RR_MODAL_ROLES)
    .setLabel("roles: roleId|label|emoji (最大5行)")
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMaxLength(1000)
    .setPlaceholder("123456789012345678|お知らせ|📢\n123456789012345678|限定|:custom_name:");

  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(channelInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(titleInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(descriptionInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(rolesInput),
  );
  return interaction.showModal(modal);
}

function showEditModal(interaction: StringSelectMenuInteraction, entry: ReactionRoleEntry): Promise<void> {
  const modal = new ModalBuilder()
    .setCustomId(`${ADMIN_EDIT_MODAL_PREFIX}${entry.entryId}`)
    .setTitle("リアクションロール編集");

  const channelInput = new TextInputBuilder()
    .setCustomId(RR_MODAL_CHANNEL)
    .setLabel("送信先チャンネルID または #mention (空欄で据え置き)")
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(64)
    .setPlaceholder(entry.channelId || "123456789012345678");
  if (entry.channelId) channelInput.setValue(entry.channelId);

  const titleInput = new TextInputBuilder()
    .setCustomId(RR_MODAL_TITLE)
    .setLabel("タイトル (空欄で据え置き)")
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(256)
    .setPlaceholder(entry.title || "リアクションロール");
  if (entry.title) titleInput.setValue(entry.title.slice(0, 256));

  const descriptionInput = new TextInputBuilder()
    .setCustomId(RR_MODAL_DESCRIPTION)
    .setLabel("説明 (空欄でクリア)")
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(false)
    .setMaxLength(1000)
    .setPlaceholder("ボタンを押してロールを付与/解除します。");
  if (entry.description) descriptionInput.setValue(entry.description.slice(0, 1000));

  const rolesInput = new TextInputBuilder()
    .setCustomId(RR_MODAL_ROLES)
    .setLabel("roles: roleId|label|emoji (空欄で据え置き)")
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(false)
    .setMaxLength(1000)
    .setPlaceholder(textInputPlaceholder(formatRolesForInput(entry.roles), "roleId|label|emoji"));
  const roleLines = formatRolesForInput(entry.roles).slice(0, 1000);
  if (roleLines) rolesInput.setValue(roleLines);

  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(channelInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(titleInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(descriptionInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(rolesInput),
  );
  return interaction.showModal(modal);
}

export async function handleReactionRoleStringSelect(
  interaction: StringSelectMenuInteraction,
  ctx: Pick<CoreDeps, "config" | "db" | "log" | "client">,
): Promise<boolean> {
  if (interaction.customId !== ADMIN_EDIT_SELECT_ID && interaction.customId !== ADMIN_DELETE_SELECT_ID) {
    return false;
  }
  if (!interaction.guild || !canManageRoles(interaction)) {
    await replyEphemeral(interaction, "ロールの管理権限がありません。");
    return true;
  }
  const entryId = interaction.values[0];
  if (!entryId) {
    await replyEphemeral(interaction, "entry_id の取得に失敗しました。");
    return true;
  }
  if (interaction.customId === ADMIN_DELETE_SELECT_ID) {
    const entry = await getEntryByEntryId(ctx.db, interaction.guild.id, entryId);
    if (!entry) {
      await replyEphemeral(interaction, "entry_id が見つかりません。");
      return true;
    }
    await deleteEntryDiscordMessage(ctx, interaction.guild, entry);
    await deleteEntryRow(ctx.db, interaction.guild.id, entryId);
    await replyEphemeral(interaction, `削除しました。entry_id=${entryId}`);
    return true;
  }
  const entry = await getEntryByEntryId(ctx.db, interaction.guild.id, entryId);
  if (!entry) {
    await replyEphemeral(interaction, "entry_id が見つかりません。");
    return true;
  }
  try {
    await showEditModal(interaction, entry);
  } catch (err) {
    ctx.log.warn(
      { err, guildId: interaction.guild.id, userId: interaction.user.id, entryId },
      "reaction role edit modal failed",
    );
    await replyEphemeral(interaction, "編集画面を開けませんでした。登録内容を確認してください。");
  }
  return true;
}

type ReactionRoleAdminDeps = Pick<CoreDeps, "config" | "db" | "log" | "client">;

// ロール行の入力を解析し、ギルド内で有効な絵文字表現へ正規化する。
async function parseAndNormalizeRoleLines(
  guild: Guild,
  rolesRaw: string,
): Promise<{ ok: true; roles: ReactionRoleEntry["roles"] } | { ok: false; error: string }> {
  const roles = parseRoleLines(rolesRaw);
  if (!roles.length) {
    return {
      ok: false,
      error: "roles の形式が不正です。 roleId|label|emoji を行単位で指定してください。",
    };
  }
  const normalized = await normalizeRoleLineEmojis(guild, roles);
  if (normalized.error) {
    return { ok: false, error: normalized.error };
  }
  return { ok: true, roles: normalized.roles };
}

// 操作者のメンバー情報を取得し、指定されたロール群を割り当て可能か検証する。
async function validateActorAssignableRoles(
  guild: Guild,
  userId: string,
  roleIds: string[],
): Promise<string | null> {
  const actor =
    guild.members.cache.get(userId) ??
    (await guild.members.fetch(userId).catch(() => null));
  if (!actor) {
    return "メンバー情報の取得に失敗しました。";
  }
  return await validateAssignableReactionRoles(guild, actor, roleIds);
}

// リアクションロール新規作成モーダルの送信内容を検証して登録する。
async function handleCreateReactionRoleModal(
  interaction: ModalSubmitInteraction,
  ctx: ReactionRoleAdminDeps,
): Promise<void> {
  if (!interaction.guild || !canManageRoles(interaction)) {
    await replyEphemeral(interaction, "ロールの管理権限がありません。");
    return;
  }

  const channelRaw = interaction.fields.getTextInputValue(RR_MODAL_CHANNEL);
  const titleRaw = interaction.fields.getTextInputValue(RR_MODAL_TITLE);
  const descriptionRaw = interaction.fields.getTextInputValue(RR_MODAL_DESCRIPTION);
  const rolesRaw = interaction.fields.getTextInputValue(RR_MODAL_ROLES);

  const channelId = extractChannelId(channelRaw);
  if (!channelId) {
    await replyEphemeral(interaction, "送信先チャンネルIDの形式が不正です。");
    return;
  }
  const title = String(titleRaw || "").trim().slice(0, 256);
  if (!title) {
    await replyEphemeral(interaction, "タイトルを入力してください。");
    return;
  }

  const parsedRoles = await parseAndNormalizeRoleLines(interaction.guild, rolesRaw);
  if (!parsedRoles.ok) {
    await replyEphemeral(interaction, parsedRoles.error);
    return;
  }

  const roleValidationError = await validateActorAssignableRoles(
    interaction.guild,
    interaction.user.id,
    parsedRoles.roles.map((item) => item.roleId),
  );
  if (roleValidationError) {
    await replyEphemeral(interaction, roleValidationError);
    return;
  }

  const entry: ReactionRoleEntry = {
    entryId: makeEntryId(),
    channelId,
    messageId: null,
    title,
    description: String(descriptionRaw || "").slice(0, 1000),
    roles: parsedRoles.roles,
  };
  try {
    const messageId = await sendOrUpdateEntryMessage(ctx, interaction.guild, entry);
    entry.messageId = messageId;
    await insertEntry(ctx.db, interaction.guild.id, entry);
    await replyEphemeral(
      interaction,
      `リアクションロールを作成しました。entry_id=${entry.entryId}`,
    );
  } catch (err) {
    ctx.log.warn(
      { err, guildId: interaction.guild.id, userId: interaction.user.id },
      "reaction role create failed",
    );
    await replyEphemeral(interaction, "作成に失敗しました。対象チャンネル、Bot の権限、ロール階層を確認してください。");
  }
}

// リアクションロール編集モーダルの送信内容を検証し、既存エントリを更新する。
async function handleEditReactionRoleModal(
  interaction: ModalSubmitInteraction,
  ctx: ReactionRoleAdminDeps,
): Promise<void> {
  if (!interaction.guild || !canManageRoles(interaction)) {
    await replyEphemeral(interaction, "ロールの管理権限がありません。");
    return;
  }
  const entryId = parseEntryIdFromEditModal(interaction.customId);
  if (!entryId) {
    await replyEphemeral(interaction, "entry_id が不正です。");
    return;
  }
  const entry = await getEntryByEntryId(ctx.db, interaction.guild.id, entryId);
  if (!entry) {
    await replyEphemeral(interaction, "entry_id が見つかりません。");
    return;
  }

  const existingRoleIds = new Set(entry.roles.map((item) => item.roleId));
  const channelRaw = String(interaction.fields.getTextInputValue(RR_MODAL_CHANNEL) || "").trim();
  const titleRaw = String(interaction.fields.getTextInputValue(RR_MODAL_TITLE) || "").trim();
  const descriptionRaw = String(interaction.fields.getTextInputValue(RR_MODAL_DESCRIPTION) || "");
  const rolesRaw = String(interaction.fields.getTextInputValue(RR_MODAL_ROLES) || "").trim();

  if (channelRaw) {
    const channelId = extractChannelId(channelRaw);
    if (!channelId) {
      await replyEphemeral(interaction, "送信先チャンネルIDの形式が不正です。");
      return;
    }
    entry.channelId = channelId;
  }
  if (titleRaw) {
    entry.title = titleRaw.slice(0, 256);
  }
  entry.description = descriptionRaw.slice(0, 1000);
  if (rolesRaw) {
    const parsedRoles = await parseAndNormalizeRoleLines(interaction.guild, rolesRaw);
    if (!parsedRoles.ok) {
      await replyEphemeral(interaction, parsedRoles.error);
      return;
    }
    entry.roles = parsedRoles.roles;
  }

  const addedRoleIds = entry.roles
    .map((item) => item.roleId)
    .filter((roleId) => !existingRoleIds.has(roleId));
  if (addedRoleIds.length > 0) {
    const roleValidationError = await validateActorAssignableRoles(
      interaction.guild,
      interaction.user.id,
      addedRoleIds,
    );
    if (roleValidationError) {
      await replyEphemeral(interaction, roleValidationError);
      return;
    }
  }

  try {
    const messageId = await sendOrUpdateEntryMessage(ctx, interaction.guild, entry);
    entry.messageId = messageId;
    await updateEntryRow(ctx.db, interaction.guild.id, entry);
    const dangerousNotice = await findDangerousRolesNotice(
      interaction.guild,
      entry.roles.map((item) => item.roleId),
    );
    await replyEphemeral(interaction, `更新しました。${dangerousNotice ?? ""}`);
  } catch (err) {
    ctx.log.warn(
      { err, guildId: interaction.guild.id, userId: interaction.user.id, entryId },
      "reaction role update failed",
    );
    await replyEphemeral(interaction, "更新に失敗しました。対象チャンネル、Bot の権限、ロール階層を確認してください。");
  }
}

export async function handleReactionRoleModal(
  interaction: ModalSubmitInteraction,
  ctx: ReactionRoleAdminDeps,
): Promise<boolean> {
  if (interaction.customId === ADMIN_CREATE_MODAL_ID) {
    await handleCreateReactionRoleModal(interaction, ctx);
    return true;
  }
  if (interaction.customId.startsWith(ADMIN_EDIT_MODAL_PREFIX)) {
    await handleEditReactionRoleModal(interaction, ctx);
    return true;
  }
  return false;
}
