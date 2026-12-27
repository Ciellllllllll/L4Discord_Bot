import {
  ApplicationCommandOptionType,
  MessageFlags,
  type APIRole,
  type Attachment,
  type ButtonInteraction,
  type InteractionDeferReplyOptions,
  type InteractionEditReplyOptions,
  type InteractionReplyOptions,
  type MessagePayload,
  type ModalSubmitInteraction,
  type Role,
} from "discord.js";
import type {
  SlashCommandAttachment,
  SlashCommandInteraction,
  SlashCommandOptionData,
  SlashCommandOptionsResolver,
  SlashCommandOptionUser,
} from "../../core/slashCommandInteraction.js";

export type StoredCommandOption = {
  name: string;
  type: number;
  value?: string | number | boolean;
  attachment?: Pick<Attachment, "id" | "name" | "url" | "size" | "contentType">;
  user?: {
    id: string;
    username: string;
    tag: string;
  };
  options?: StoredCommandOption[];
};

export type StoredSlashCommand = {
  commandName: string;
  guildId: string;
  channelId: string;
  userId: string;
  options: StoredCommandOption[];
};

function storeOption(option: SlashCommandOptionData): StoredCommandOption {
  const stored: StoredCommandOption = {
    name: option.name,
    type: option.type,
  };
  if (typeof option.value === "string" || typeof option.value === "number" || typeof option.value === "boolean") {
    stored.value = option.value;
  }
  if (option.user) {
    stored.user = {
      id: option.user.id,
      username: option.user.username,
      tag: option.user.tag,
    };
    stored.value ??= option.user.id;
  }
  if (option.attachment) {
    const { id, name, url, size, contentType } = option.attachment;
    stored.attachment = { id, name, url, size, contentType };
  }
  if (option.options && option.options.length > 0) {
    stored.options = option.options.map(storeOption);
  }
  return stored;
}

export function storeSlashCommand(
  interaction: Pick<SlashCommandInteraction, "commandName" | "guildId" | "channelId" | "user" | "options">,
): StoredSlashCommand {
  return {
    commandName: interaction.commandName,
    guildId: interaction.guildId!,
    channelId: interaction.channelId,
    userId: interaction.user.id,
    options: interaction.options.data.map(storeOption),
  };
}

function activeOptions(options: StoredCommandOption[]): StoredCommandOption[] {
  const subcommand = options.find((option) => option.type === ApplicationCommandOptionType.Subcommand);
  return subcommand?.options ?? options;
}

function findOption(options: StoredCommandOption[], name: string): StoredCommandOption | undefined {
  return activeOptions(options).find((option) => option.name === name);
}

function requireValue<T>(value: T | null, required: true): T;
function requireValue<T>(value: T | null, required?: boolean): T | null;
function requireValue<T>(value: T | null, required?: boolean): T | null {
  if (value === null && required) {
    throw new Error("Required option missing");
  }
  return value;
}

function storedUserToUser(stored: StoredCommandOption["user"]): SlashCommandOptionUser | null {
  if (!stored) {
    return null;
  }
  return {
    id: stored.id,
    username: stored.username,
    tag: stored.tag,
    toString: () => `<@${stored.id}>`,
  };
}

function createStoredOptionsResolver(options: StoredCommandOption[]): SlashCommandOptionsResolver {
  function getString(name: string, required: true): string;
  function getString(name: string, required?: boolean): string | null;
  function getString(name: string, required?: boolean): string | null {
    const value = findOption(options, name)?.value;
    return requireValue(typeof value === "string" ? value : null, required);
  }

  function getAttachment(name: string, required: true): SlashCommandAttachment;
  function getAttachment(name: string, required?: boolean): SlashCommandAttachment | null;
  function getAttachment(name: string, required?: boolean): SlashCommandAttachment | null {
    return requireValue(findOption(options, name)?.attachment ?? null, required);
  }

  function getInteger(name: string, required: true): number;
  function getInteger(name: string, required?: boolean): number | null;
  function getInteger(name: string, required?: boolean): number | null {
    const value = findOption(options, name)?.value;
    return requireValue(typeof value === "number" ? Math.trunc(value) : null, required);
  }

  function getBoolean(name: string, required: true): boolean;
  function getBoolean(name: string, required?: boolean): boolean | null;
  function getBoolean(name: string, required?: boolean): boolean | null {
    const value = findOption(options, name)?.value;
    return requireValue(typeof value === "boolean" ? value : null, required);
  }

  function getUser(name: string, required: true): SlashCommandOptionUser;
  function getUser(name: string, required?: boolean): SlashCommandOptionUser | null;
  function getUser(name: string, required?: boolean): SlashCommandOptionUser | null {
    const user = storedUserToUser(findOption(options, name)?.user);
    return requireValue(user, required);
  }

  function getRole(name: string, required: true): Role | APIRole;
  function getRole(name: string, required?: boolean): Role | APIRole | null;
  function getRole(name: string, required?: boolean): Role | APIRole | null {
    // StoredSlashCommand はロールを保存しないため、指定あり・必須のときは明示的に失敗させる。
    if (findOption(options, name) || required) {
      throw new Error(`Role option "${name}" cannot be replayed after anonymous survey`);
    }
    return null;
  }

  function getSubcommand(required?: true): string;
  function getSubcommand(required: false): string | null;
  function getSubcommand(required?: boolean): string | null {
    const subcommand = options.find((option) => option.type === ApplicationCommandOptionType.Subcommand)?.name ?? null;
    return requireValue(subcommand, required ?? true);
  }

  return {
    data: options,
    getString,
    getAttachment,
    getInteger,
    getBoolean,
    getUser,
    getRole,
    getSubcommand,
  };
}

function hasEphemeralFlag(payload?: InteractionDeferReplyOptions): boolean {
  if (!payload) {
    return false;
  }
  if (payload.flags === MessageFlags.Ephemeral) {
    return true;
  }
  return Boolean(payload.ephemeral);
}

// アンケート完了後に保存済みコマンドを再実行するための操作オブジェクトを組み立てる。
export function createSurveyReplayInteraction(
  interaction: ButtonInteraction | ModalSubmitInteraction,
  command: StoredSlashCommand,
): SlashCommandInteraction {
  const replay: SlashCommandInteraction = {
    commandName: command.commandName,
    guildId: command.guildId,
    channelId: command.channelId,
    guild: interaction.guild,
    channel: interaction.channel,
    client: interaction.client,
    user: interaction.user,
    member: interaction.member,
    appPermissions: interaction.appPermissions,
    replied: false,
    deferred: false,
    inGuild: () => true,
    options: createStoredOptionsResolver(command.options),
    reply: async (payload: string | MessagePayload | InteractionReplyOptions) => {
      replay.replied = true;
      return interaction.reply(payload);
    },
    deferReply: async (payload?: InteractionDeferReplyOptions) => {
      replay.deferred = true;
      return interaction.deferReply({ ephemeral: hasEphemeralFlag(payload) });
    },
    editReply: async (payload: string | MessagePayload | InteractionEditReplyOptions) => {
      return interaction.editReply(payload);
    },
    followUp: async (payload: string | MessagePayload | InteractionReplyOptions) => {
      return interaction.followUp(payload);
    },
    fetchReply: async () => interaction.fetchReply(),
    showModal: async (modal: Parameters<ButtonInteraction["showModal"]>[0]) => {
      // モーダル送信への応答として別のモーダルは開けない
      if (interaction.isModalSubmit()) {
        throw new Error("Cannot show a modal in response to a modal submit");
      }
      const result = await interaction.showModal(modal);
      replay.replied = true;
      return result;
    },
  };
  return replay;
}
