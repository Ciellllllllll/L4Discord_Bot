import type {
  APIRole,
  Attachment,
  ButtonInteraction,
  ChatInputCommandInteraction,
  InteractionDeferReplyOptions,
  InteractionEditReplyOptions,
  InteractionReplyOptions,
  InteractionResponse,
  Message,
  MessagePayload,
  Role,
  User,
} from "discord.js";

// 再実行時の添付オプションで参照できる最小限の項目。
export type SlashCommandAttachment = Pick<
  Attachment,
  "id" | "name" | "url" | "size" | "contentType"
>;

// 再実行時のユーザーオプションで参照できる最小限の項目。
export type SlashCommandOptionUser = Pick<
  User,
  "id" | "username" | "tag" | "toString"
>;

// 再実行用にシリアライズ可能なオプション配列の要素型。
export type SlashCommandOptionData = {
  readonly name: string;
  readonly type: number;
  readonly value?: string | number | boolean;
  readonly attachment?: SlashCommandAttachment;
  readonly user?: Pick<User, "id" | "username" | "tag">;
  readonly options?: readonly SlashCommandOptionData[];
};

// スラッシュコマンド処理が参照するオプション解決インターフェース。
export type SlashCommandOptionsResolver = {
  readonly data: readonly SlashCommandOptionData[];
  getString(name: string, required: true): string;
  getString(name: string, required?: boolean): string | null;
  getAttachment(name: string, required: true): SlashCommandAttachment;
  getAttachment(name: string, required?: boolean): SlashCommandAttachment | null;
  getInteger(name: string, required: true): number;
  getInteger(name: string, required?: boolean): number | null;
  getBoolean(name: string, required: true): boolean;
  getBoolean(name: string, required?: boolean): boolean | null;
  getUser(name: string, required: true): SlashCommandOptionUser;
  getUser(name: string, required?: boolean): SlashCommandOptionUser | null;
  getRole(name: string, required: true): Role | APIRole;
  getRole(name: string, required?: boolean): Role | APIRole | null;
  getSubcommand(required?: true): string;
  getSubcommand(required: false): string | null;
};

// 本物の ChatInputCommandInteraction とアンケート後の再実行オブジェクトの共通契約。
export type SlashCommandInteraction = Pick<
  ChatInputCommandInteraction,
  | "commandName"
  | "guildId"
  | "channelId"
  | "guild"
  | "channel"
  | "client"
  | "user"
  | "member"
  | "appPermissions"
  | "replied"
  | "deferred"
> & {
  inGuild(): boolean;
  options: SlashCommandOptionsResolver;
  reply(options: string | MessagePayload | InteractionReplyOptions): Promise<InteractionResponse | Message>;
  deferReply(options?: InteractionDeferReplyOptions): Promise<InteractionResponse | Message>;
  editReply(options: string | MessagePayload | InteractionEditReplyOptions): Promise<Message>;
  followUp(options: string | MessagePayload | InteractionReplyOptions): Promise<Message>;
  fetchReply(): Promise<Message>;
  showModal(modal: Parameters<ButtonInteraction["showModal"]>[0]): Promise<void>;
};
