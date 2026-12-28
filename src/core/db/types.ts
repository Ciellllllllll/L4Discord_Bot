import type { ColumnType, Generated } from "kysely";

// 読み取り時は Date、書き込み（INSERT / UPDATE）時は Date または ISO 文字列を受け付ける日時列。
export type TimestampColumn = ColumnType<Date, Date | string, Date | string>;
export type NullableTimestampColumn = ColumnType<Date | null, Date | string | null, Date | string | null>;

export interface GuildSettingsRow {
  guild_id: string;
  data: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  updated_at: TimestampColumn;
  revision: number;
}

export interface InteractionSessionsRow {
  id: string;
  guild_id: string;
  domain: string;
  action: string;
  payload: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  executor_user_id: string | null;
  expires_at: TimestampColumn;
  created_at: TimestampColumn;
}

export interface DetecterIncidentsRow {
  id: Generated<string>;
  guild_id: string;
  audit_entry_id: string;
  executor_id: string;
  target_id: string;
  action_type: string;
  reason: string | null;
  appeal_ticket_id: string | null;
  created_at: TimestampColumn;
}

export type TimeoutRecordStatus = "active" | "released" | "expired" | "banned";

export interface DetecterTimeoutRecordsRow {
  event_id: string;
  guild_id: string;
  target_id: string;
  actor_id: string;
  reason: string | null;
  status: TimeoutRecordStatus;
  timeout_end: TimestampColumn;
  ended_at: NullableTimestampColumn;
  log_channel_id: string | null;
  log_message_id: string | null;
  dm_message_id: string | null;
  appeal_context_id: string | null;
  needs_refresh: Generated<boolean>;
}

export interface AuditLogCursorsRow {
  guild_id: string;
  last_snowflake: string;
}

export interface TicketsRow {
  id: Generated<string>;
  guild_id: string;
  kind: string;
  status: string;
  opener_id: string | null;
  assignee_id: string | null;
  data: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface AppealsRow {
  id: string;
  code: string;
  guild_id: string;
  user_id: string;
  punishment_type: string;
  punishment_reason: string | null;
  timeout_start: number;
  timeout_end: number;
  status: string;
  appeal_reason: string | null;
  detecter_incident_id: string | null;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
  reviewer_id: string | null;
  review_note: string | null;
  review_message_id: string | null;
  hold_thread_id: string | null;
}

export interface ModmailThreadsRow {
  id: string;
  guild_id: string;
  user_id: string;
  channel_id: string | null;
  thread_id: string | null;
  status: string;
  data: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  created_at: TimestampColumn;
}

// Modmail スタッフ返信キュー（!reply → 承認後にユーザーへ DM）

export interface ModmailRepliesRow {
  id: string;
  ticket_id: string;
  appeal_id: string | null;
  guild_id: string;
  user_id: string;
  thread_id: string;
  status: string;
  source_message_id: string;
  confirm_message_id: string | null;
  author_staff_id: string;
  approver_staff_id: string | null;
  content: string | null;
  fixed_reply_body: string;
  attachment_metadata: string;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
  approved_at: NullableTimestampColumn;
  rejected_at: NullableTimestampColumn;
  sent_at: NullableTimestampColumn;
  failed_at: NullableTimestampColumn;
  cancelled_at: NullableTimestampColumn;
  cancel_reason: string | null;
  failure_reason: string | null;
  close_reason: string | null;
}

export interface ModmailEventsRow {
  id: Generated<number>;
  event_type: string;
  payload: string;
  created_at: TimestampColumn;
}

// DiscordBOTv2 modmail_intakes 相当（DM 前の受付状態）

export interface ModmailIntakesRow {
  guild_id: string;
  user_id: string;
  status: string;
  requested_at: TimestampColumn;
  dm_sent_at: NullableTimestampColumn;
  updated_at: TimestampColumn;
}

export interface WerewolfGamesRow {
  id: Generated<string>;
  guild_id: string;
  channel_id: string;
  host_id: string;
  phase: string;
  state: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface EconomyAccountsRow {
  guild_id: string;
  user_id: string;
  balance: bigint;
  xp: bigint;
  updated_at: TimestampColumn;
}

export interface EconomyLedgerRow {
  id: Generated<bigint>;
  guild_id: string;
  user_id: string;
  delta: bigint;
  reason: string;
  meta: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  created_at: TimestampColumn;
}

export interface KeywordStatsRow {
  guild_id: string;
  user_id: string;
  keyword_key: string;
  count: bigint;
  updated_at: TimestampColumn;
}

export interface ReactionRoleMessagesRow {
  id: Generated<string>;
  guild_id: string;
  channel_id: string;
  message_id: string;
  config: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  created_at: TimestampColumn;
}

// ボタン式リアクションロール（1エントリ = 1公開メッセージ、最大5ロール）

export interface ReactionRoleEntriesRow {
  id: string;
  guild_id: string;
  entry_id: string;
  channel_id: string;
  message_id: string | null;
  title: string;
  description: string;
  roles_json: string;
  created_at: TimestampColumn;
}

export interface PanelMessagesRow {
  id: Generated<string>;
  guild_id: string;
  panel_kind: string;
  channel_id: string;
  message_id: string;
  data: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  created_at: TimestampColumn;
}

export interface StampUsageRow {
  guild_id: string;
  user_id: string;
  emoji_id: string;
  emoji_name: string;
  count: bigint;
  updated_at: TimestampColumn;
}

export interface RemindersRow {
  id: string;
  guild_id: string;
  channel_id: string;
  author_id: string;
  body: string;
  fire_at: string;
  status: string;
  data: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  created_at: TimestampColumn;
}

export interface TodosRow {
  id: string;
  guild_id: string;
  channel_id: string | null;
  author_id: string;
  title: string;
  body: string | null;
  status: string;
  due_at: string | null;
  created_at: TimestampColumn;
}

export interface AnnouncementsRow {
  id: string;
  guild_id: string;
  channel_id: string;
  author_id: string;
  title: string;
  body: string;
  scheduled_at: string | null;
  posted_at: string | null;
  status: string;
  created_at: TimestampColumn;
}

export interface VcPanelConfigsRow {
  id: string;
  guild_id: string;
  category_id: string;
  name: string;
  data: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  created_at: TimestampColumn;
}

export interface AiHistoryRow {
  id: string;
  guild_id: string;
  user_id: string;
  role: string;
  content: string;
  meta: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  created_at: TimestampColumn;
}

export interface AiUserPromptsRow {
  user_id: string;
  prompt: string;
  updated_at: TimestampColumn;
}

export interface AiR18UserSettingsRow {
  guild_id: string;
  user_id: string;
  enabled: number;
  updated_at: string;
}

export interface AnonymousSurveyResponsesRow {
  id: string;
  guild_id: string;
  rating: number | null;
  improvement: string | null;
  bug_report: string | null;
  created_at: TimestampColumn;
}

export interface AnonymousSurveyUserStateRow {
  guild_id: string;
  user_id: string;
  last_action: string;
  next_prompt_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface VxTwitterPreviewStatesRow {
  message_id: string;
  guild_id: string;
  channel_id: string;
  tweet_url: string;
  tweet: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  translations: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  expires_at: TimestampColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface PreviewTranslationStatesRow {
  message_id: string;
  guild_id: string;
  channel_id: string;
  source_kind: "x" | "youtube" | "steam" | "github" | "tiktok" | "instagram" | "web";
  source_url: string;
  document: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  translations: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  expires_at: TimestampColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface PreviewSummariesRow {
  source_url: string;
  should_summarize: boolean;
  summary: string;
  model: string | null;
  expires_at: TimestampColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface SteamExchangeRatesRow {
  rate_date: string;
  rate: string | null;
  status: "pending" | "succeeded" | "failed";
  attempted_at: TimestampColumn;
  fetched_at: NullableTimestampColumn;
  error_message: string | null;
}

export interface PollsRow {
  id: string;
  guild_id: string;
  channel_id: string;
  message_id: string | null;
  kind: string;
  status: string;
  state: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  /** 楽観的ロック用。polls.state の更新ごとに単調増加する。 */
  state_revision: Generated<number>;
  ends_at: string | null;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

// /q 会話履歴（data/AI_History.db）

export interface AiHistoryDatabase {
  ai_history: AiHistoryRow;
}

// 自動モデレーション設定（data/Automoderation.db）

export interface AutomodGuildSettingsRow {
  guild_id: string;
  data: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  updated_at: TimestampColumn;
}

export type RaidSessionPhase = "active" | "restoring";

export interface RaidSessionsRow {
  guild_id: string;
  phase: RaidSessionPhase;
  started_at: TimestampColumn;
  started_by: string | null;
  invites_were_paused: boolean;
  permission_snapshot: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
}

export interface AutomoderationDatabase {
  automod_guild_settings: AutomodGuildSettingsRow;
  raid_sessions: RaidSessionsRow;
}

// リマインダーハブ専用（既定: data/reminder.db）

export interface ReminderDatabase {
  reminders: RemindersRow;
}

// Modmail / appeals / 汎用 tickets（data/ticket.db）

export interface TicketDatabase {
  tickets: TicketsRow;
  appeals: AppealsRow;
  modmail_threads: ModmailThreadsRow;
  modmail_intakes: ModmailIntakesRow;
  modmail_replies: ModmailRepliesRow;
  modmail_events: ModmailEventsRow;
}

export interface Database {
  guild_settings: GuildSettingsRow;
  interaction_sessions: InteractionSessionsRow;
  detecter_incidents: DetecterIncidentsRow;
  detecter_timeout_records: DetecterTimeoutRecordsRow;
  audit_log_cursors: AuditLogCursorsRow;
  werewolf_games: WerewolfGamesRow;
  economy_accounts: EconomyAccountsRow;
  economy_ledger: EconomyLedgerRow;
  keyword_stats: KeywordStatsRow;
  reaction_role_messages: ReactionRoleMessagesRow;
  reaction_role_entries: ReactionRoleEntriesRow;
  panel_messages: PanelMessagesRow;
  stamp_usage: StampUsageRow;
  todos: TodosRow;
  announcements: AnnouncementsRow;
  vc_panel_configs: VcPanelConfigsRow;
  polls: PollsRow;
  ai_r18_user_settings: AiR18UserSettingsRow;
  ai_user_prompts: AiUserPromptsRow;
  anonymous_survey_responses: AnonymousSurveyResponsesRow;
  anonymous_survey_user_state: AnonymousSurveyUserStateRow;
  vx_twitter_preview_states: VxTwitterPreviewStatesRow;
  preview_translation_states: PreviewTranslationStatesRow;
  preview_summaries: PreviewSummariesRow;
  steam_exchange_rates: SteamExchangeRatesRow;
}
