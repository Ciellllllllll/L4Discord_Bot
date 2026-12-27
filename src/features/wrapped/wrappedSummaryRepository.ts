import type { PgQueryable } from "../../core/db/postgres.js";
import type { CounterRow } from "./wrappedCounterFold.js";

export type WrappedUserQueryScope = {
  guildId: string;
  userId: string;
  year: number;
};

export type WrappedMessageAggregateRow = {
  msg_count: string;
  total_chars: string;
  max_chars: string;
  total_words: string;
  total_lines: string;
  edit_count: string;
  delete_count: string;
  pin_count: string;
  attachment_count: string;
  attachment_bytes: string;
  image_count: string;
  video_count: string;
  audio_count: string;
  gif_count: string;
  sticker_count: string;
  url_count: string;
  late_night_count: string;
};

export type WrappedInitialMessageBatch = {
  cutoffIso: string | null;
  messageAggregate: WrappedMessageAggregateRow | undefined;
};

export type WrappedBuzzMessageRow = {
  message_id: string;
  channel_id: string;
  reaction_received_count: number;
  content_snippet: string;
  created_at: string;
};

export type WrappedMessageDetails = {
  counterRows: CounterRow[];
  topWordsRows: Array<{ token: string; cnt: string }>;
  buzzRow: WrappedBuzzMessageRow | undefined;
  rankRows: Array<{ user_id: string; cnt: string }>;
  rawEventCount: string | undefined;
};

export type WrappedVoiceSegmentRow = {
  segment_type: string;
  total_sec: string;
  max_sec: string;
  seg_count: string;
};

export type WrappedVoiceDetails = {
  segmentRows: WrappedVoiceSegmentRow[];
  channelRows: Array<{ channel_id: string; total_sec: string }>;
  coPresenceRows: Array<{ partner_user_id: string; total_sec: string }>;
};

export type WrappedReactionAggRow = {
  given_count: string;
  removed_count: string;
  fastest_sec: string | null;
};

export type WrappedReactionDetails = {
  reactionAgg: WrappedReactionAggRow | undefined;
  reactionReceivedCount: string | undefined;
  emojiRows: Array<{ emoji_key: string; cnt: string }>;
  socialRows: Array<{ partner_id: string; cnt: string }>;
};

export type WrappedPresenceDetails = {
  statusRows: Array<{ status_or_name: string; total_sec: string }>;
  gameRows: Array<{ status_or_name: string; total_sec: string }>;
};

// ギルド単位の切り替え基準時刻（UTC ISO）と新規メッセージ統計を並列で取得する。
export async function loadWrappedInitialMessageBatch(
  mainPgPool: PgQueryable,
  scope: WrappedUserQueryScope,
): Promise<WrappedInitialMessageBatch> {
  const { guildId, userId, year } = scope;
  const [guildCutoffRes, msgAggRes] = await Promise.all([
    mainPgPool.query<{ cutoff_iso: string | null }>(
      `
        SELECT to_char(MIN(created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS cutoff_iso
        FROM wrapped_message_stats
        WHERE guild_id = $1 AND year = $2
      `,
      [guildId, year],
    ),
    mainPgPool.query<WrappedMessageAggregateRow>(
      `
        SELECT
          COUNT(*)::text AS msg_count,
          COALESCE(SUM(char_count), 0)::text AS total_chars,
          COALESCE(MAX(char_count), 0)::text AS max_chars,
          COALESCE(SUM(word_count), 0)::text AS total_words,
          COALESCE(SUM(line_count), 0)::text AS total_lines,
          COALESCE(SUM(edit_count), 0)::text AS edit_count,
          COUNT(*) FILTER (WHERE is_deleted)::text AS delete_count,
          COUNT(*) FILTER (WHERE is_pinned)::text AS pin_count,
          COALESCE(SUM(attachment_count), 0)::text AS attachment_count,
          COALESCE(SUM(attachment_bytes), 0)::text AS attachment_bytes,
          COALESCE(SUM(image_count), 0)::text AS image_count,
          COALESCE(SUM(video_count), 0)::text AS video_count,
          COALESCE(SUM(audio_count), 0)::text AS audio_count,
          COALESCE(SUM(gif_count), 0)::text AS gif_count,
          COALESCE(SUM(sticker_count), 0)::text AS sticker_count,
          COALESCE(SUM(url_count), 0)::text AS url_count,
          COUNT(*) FILTER (WHERE is_late_night)::text AS late_night_count
        FROM wrapped_message_stats
        WHERE guild_id = $1 AND year = $2 AND user_id = $3
      `,
      [guildId, year, userId],
    ),
  ]);

  return {
    cutoffIso: guildCutoffRes.rows[0]?.cutoff_iso ?? null,
    messageAggregate: msgAggRes.rows[0],
  };
}

// カウンタ・頻出語・バズ投稿・サーバー内発言数・生イベント件数を並列で取得する。
export async function loadWrappedMessageDetails(
  mainPgPool: PgQueryable,
  scope: WrappedUserQueryScope,
): Promise<WrappedMessageDetails> {
  const { guildId, userId, year } = scope;
  const [counterRes, topWordsRes, buzzRes, rankRes, rawCountRes] = await Promise.all([
    mainPgPool.query<CounterRow>(
      `
        SELECT metric_key, dimension_key, count::text AS count
        FROM wrapped_metric_counters
        WHERE guild_id = $1 AND year = $2 AND user_id = $3
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ token: string; cnt: string }>(
      `
        SELECT token, COUNT(*)::text AS cnt
        FROM wrapped_message_stats, jsonb_array_elements_text(tokens) AS token
        WHERE guild_id = $1 AND year = $2 AND user_id = $3 AND NOT is_deleted
        GROUP BY token
        ORDER BY COUNT(*) DESC
        LIMIT 5
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<WrappedBuzzMessageRow>(
      `
        SELECT message_id, channel_id, reaction_received_count, content_snippet, created_at::text AS created_at
        FROM wrapped_message_stats
        WHERE guild_id = $1 AND year = $2 AND user_id = $3 AND NOT is_deleted AND reaction_received_count > 0
        ORDER BY reaction_received_count DESC, created_at DESC
        LIMIT 1
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ user_id: string; cnt: string }>(
      `
        SELECT user_id, COUNT(*)::text AS cnt
        FROM wrapped_message_stats
        WHERE guild_id = $1 AND year = $2
        GROUP BY user_id
      `,
      [guildId, year],
    ),
    mainPgPool.query<{ cnt: string }>(
      `
        SELECT COUNT(*)::text AS cnt
        FROM wrapped_raw_events
        WHERE guild_id = $1 AND year = $2 AND user_id = $3
      `,
      [guildId, year, userId],
    ),
  ]);

  return {
    counterRows: counterRes.rows,
    topWordsRows: topWordsRes.rows,
    buzzRow: buzzRes.rows[0],
    rankRows: rankRes.rows,
    rawEventCount: rawCountRes.rows[0]?.cnt,
  };
}

// VC セグメント・チャンネル別通話時間・同席パートナー上位を並列で取得する。
export async function loadWrappedVoiceDetails(
  mainPgPool: PgQueryable,
  scope: WrappedUserQueryScope,
): Promise<WrappedVoiceDetails> {
  const { guildId, userId, year } = scope;
  const [vcSegRes, vcChannelRes, coPresRes] = await Promise.all([
    mainPgPool.query<WrappedVoiceSegmentRow>(
      `
        SELECT
          segment_type,
          COALESCE(SUM(duration_sec), 0)::text AS total_sec,
          COALESCE(MAX(duration_sec), 0)::text AS max_sec,
          COUNT(*)::text AS seg_count
        FROM wrapped_voice_segments
        WHERE guild_id = $1 AND year = $2 AND user_id = $3
        GROUP BY segment_type
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ channel_id: string; total_sec: string }>(
      `
        SELECT channel_id, COALESCE(SUM(duration_sec), 0)::text AS total_sec
        FROM wrapped_voice_segments
        WHERE guild_id = $1 AND year = $2 AND user_id = $3 AND segment_type = 'join'
        GROUP BY channel_id
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ partner_user_id: string; total_sec: string }>(
      `
        SELECT partner_user_id, COALESCE(SUM(duration_sec), 0)::text AS total_sec
        FROM wrapped_voice_co_presence
        WHERE guild_id = $1 AND year = $2 AND user_id = $3
        GROUP BY partner_user_id
        ORDER BY SUM(duration_sec) DESC
        LIMIT 5
      `,
      [guildId, year, userId],
    ),
  ]);

  return {
    segmentRows: vcSegRes.rows,
    channelRows: vcChannelRes.rows,
    coPresenceRows: coPresRes.rows,
  };
}

// リアクションの送受信・絵文字別・交流相手別集計を並列で取得する。
export async function loadWrappedReactionDetails(
  mainPgPool: PgQueryable,
  scope: WrappedUserQueryScope,
): Promise<WrappedReactionDetails> {
  const { guildId, userId, year } = scope;
  const [reactAggRes, reactRecvRes, reactEmojiRes, reactSocialRes] = await Promise.all([
    mainPgPool.query<WrappedReactionAggRow>(
      `
        SELECT
          COUNT(DISTINCT (message_id, user_id, emoji_key)) FILTER (WHERE action = 'add')::text AS given_count,
          COUNT(*) FILTER (WHERE action = 'remove')::text AS removed_count,
          MIN(latency_sec) FILTER (WHERE action = 'add' AND latency_sec IS NOT NULL)::text AS fastest_sec
        FROM wrapped_reaction_events
        WHERE guild_id = $1 AND year = $2 AND user_id = $3
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ recv_count: string }>(
      `
        WITH latest AS (
          SELECT DISTINCT ON (message_id, user_id, emoji_key) action
          FROM wrapped_reaction_events
          WHERE guild_id = $1 AND year = $2 AND message_author_id = $3 AND user_id <> $3
          ORDER BY message_id, user_id, emoji_key, occurred_at DESC, id DESC
        )
        SELECT COUNT(*) FILTER (WHERE action = 'add')::text AS recv_count
        FROM latest
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ emoji_key: string; cnt: string }>(
      `
        SELECT emoji_key, COUNT(DISTINCT (message_id, emoji_key))::text AS cnt
        FROM wrapped_reaction_events
        WHERE guild_id = $1 AND year = $2 AND user_id = $3 AND action = 'add'
        GROUP BY emoji_key
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ partner_id: string; cnt: string }>(
      `
        SELECT partner_id, COUNT(*)::text AS cnt
        FROM (
          SELECT DISTINCT message_id, emoji_key, message_author_id AS partner_id
          FROM wrapped_reaction_events
          WHERE guild_id = $1 AND year = $2 AND user_id = $3 AND action = 'add'
            AND message_author_id IS NOT NULL AND message_author_id <> $3
          UNION ALL
          SELECT DISTINCT message_id, emoji_key, user_id AS partner_id
          FROM wrapped_reaction_events
          WHERE guild_id = $1 AND year = $2 AND message_author_id = $3 AND action = 'add'
            AND user_id <> $3
        ) sub
        GROUP BY partner_id
      `,
      [guildId, year, userId],
    ),
  ]);

  return {
    reactionAgg: reactAggRes.rows[0],
    reactionReceivedCount: reactRecvRes.rows[0]?.recv_count,
    emojiRows: reactEmojiRes.rows,
    socialRows: reactSocialRes.rows,
  };
}

// プレゼンスのステータス別時間とプレイ時間上位ゲームを並列で取得する。
export async function loadWrappedPresenceDetails(
  mainPgPool: PgQueryable,
  scope: WrappedUserQueryScope,
): Promise<WrappedPresenceDetails> {
  const { guildId, userId, year } = scope;
  const [presStatusRes, gameRes] = await Promise.all([
    mainPgPool.query<{ status_or_name: string; total_sec: string }>(
      `
        SELECT status_or_name, COALESCE(SUM(duration_sec), 0)::text AS total_sec
        FROM wrapped_presence_sessions
        WHERE guild_id = $1 AND year = $2 AND user_id = $3 AND session_kind = 'status'
        GROUP BY status_or_name
      `,
      [guildId, year, userId],
    ),
    mainPgPool.query<{ status_or_name: string; total_sec: string }>(
      `
        SELECT status_or_name, COALESCE(SUM(duration_sec), 0)::text AS total_sec
        FROM wrapped_presence_sessions
        WHERE guild_id = $1 AND year = $2 AND user_id = $3 AND session_kind <> 'status' AND session_kind <> 'spotify'
        GROUP BY status_or_name
        ORDER BY SUM(duration_sec) DESC
        LIMIT 5
      `,
      [guildId, year, userId],
    ),
  ]);

  return {
    statusRows: presStatusRes.rows,
    gameRows: gameRes.rows,
  };
}
