import type {
  ButtonInteraction,
  ChannelSelectMenuInteraction,
  GuildMember,
  Message,
  ModalSubmitInteraction,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
  StringSelectMenuInteraction,
} from "discord.js";
import type { AppConfig } from "./config.js";
import type { CoreDeps } from "./deps.js";
import type { SlashCommandInteraction } from "./slashCommandInteraction.js";

// 機能モジュールが公開する、コマンド・コンポーネント・投稿・定期処理の入口。

type ButtonComponentRoute = {
  kind: "button";
  prefix: string;
  /** true のとき、対象サーバー以外の操作も受け取る。 */
  allowOutsideTargetGuild?: boolean;
  /** false を返したときだけ未処理扱いとし、true または undefined は処理済みとする。 */
  handle(interaction: ButtonInteraction): Promise<boolean | void>;
};

type ModalComponentRoute = {
  kind: "modal";
  prefix: string;
  /** true のとき、対象サーバー以外の操作も受け取る。 */
  allowOutsideTargetGuild?: boolean;
  /** false を返したときだけ未処理扱いとし、true または undefined は処理済みとする。 */
  handle(interaction: ModalSubmitInteraction): Promise<boolean | void>;
};

type StringSelectComponentRoute = {
  kind: "stringSelect";
  prefix: string;
  /** true のとき、対象サーバー以外の操作も受け取る。 */
  allowOutsideTargetGuild?: boolean;
  /** false を返したときだけ未処理扱いとし、true または undefined は処理済みとする。 */
  handle(interaction: StringSelectMenuInteraction): Promise<boolean | void>;
};

type ChannelSelectComponentRoute = {
  kind: "channelSelect";
  prefix: string;
  /** true のとき、対象サーバー以外の操作も受け取る。 */
  allowOutsideTargetGuild?: boolean;
  /** false を返したときだけ未処理扱いとし、true または undefined は処理済みとする。 */
  handle(interaction: ChannelSelectMenuInteraction): Promise<boolean | void>;
};

export type ComponentRoute =
  | ButtonComponentRoute
  | ModalComponentRoute
  | StringSelectComponentRoute
  | ChannelSelectComponentRoute;

export type MessageStage = "record" | "moderation" | "reply";

export type MessageRouteContext = {
  isEdit: boolean;
};

export type CommandRoute = {
  /** 関数の場合は botProfile ごとに定義を返す。null を返すプロファイルでは登録しない。 */
  definition:
    | RESTPostAPIChatInputApplicationCommandsJSONBody
    | ((botProfile: AppConfig["BOT_PROFILE"]) => RESTPostAPIChatInputApplicationCommandsJSONBody | null);
  execute(interaction: SlashCommandInteraction, member: GuildMember | null): Promise<void>;
  /** true のとき、匿名アンケートの回答前でもコマンドを実行する。 */
  skipSurvey?: boolean;
};

type RecordMessageRoute = {
  name: string;
  stage: "record";
  handle(message: Message): Promise<void>;
};

type ModerationMessageRoute = {
  name: string;
  stage: "moderation";
  /** true を返すと、同じ段階の後続ルートと後段の処理を止める。 */
  handle(message: Message, context: MessageRouteContext): Promise<boolean>;
};

type ReplyMessageRoute = {
  name: string;
  stage: "reply";
  /** true を返すと、同じ段階の後続ルートと後段の処理を止める。 */
  handle(message: Message): Promise<boolean>;
};

export type MessageRoute = RecordMessageRoute | ModerationMessageRoute | ReplyMessageRoute;

export type ScheduledJob = {
  name: string;
  intervalMs: number;
  runOnStart?: boolean;
  timeoutMs?: number;
  run(): Promise<void>;
};

export type FeatureHandlers = {
  commands?: readonly CommandRoute[];
  components?: readonly ComponentRoute[];
  messages?: readonly MessageRoute[];
  jobs?: readonly ScheduledJob[];
  onReady?(): Promise<void>;
  stop?(): Promise<void>;
};

export type FeatureModule<TDeps = CoreDeps> = {
  name: string;
  create: (deps: TDeps) => FeatureHandlers;
};
