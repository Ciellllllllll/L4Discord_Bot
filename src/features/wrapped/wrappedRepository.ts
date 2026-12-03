import type { PgQueryable } from "../../core/db/postgres.js";
import type { MessageAnalysisResult, MetricCounterDelta, RawEventInput } from "./wrappedTypes.js";

const MAX_SNIPPET_LENGTH = 160;

// 生イベントログを1件記録する。
export async function insertWrappedRawEvent(
  pool: PgQueryable,
  input: RawEventInput,
): Promise<void> {
  const occurredAt = input.occurredAt ?? new Date();
  await pool.query(
    `
      INSERT INTO wrapped_raw_events (
        guild_id, year, event_type, user_id, target_user_id, channel_id, message_id, occurred_at, payload
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
    `,
    [
      input.guildId,
      input.year,
      input.eventType,
      input.userId ?? null,
      input.targetUserId ?? null,
      input.channelId ?? null,
      input.messageId ?? null,
      occurredAt.toISOString(),
      JSON.stringify(input.payload ?? {}),
    ],
  );
}

// 汎用メトリクスカウンタをキー昇順にソートして一括加算する（デッドロック防止）。
export async function incrementWrappedMetricCounters(
  pool: PgQueryable,
  deltas: MetricCounterDelta[],
): Promise<void> {
  if (deltas.length === 0) {
    return;
  }

  const merged = new Map<string, {
    guildId: string;
    year: number;
    userId: string;
    metricKey: string;
    dimensionKey: string;
    countDelta: number;
    valueDelta: number;
  }>();

  for (const delta of deltas) {
    if (!delta.userId) {
      continue;
    }
    const dimensionKey = delta.dimensionKey.slice(0, 180);
    const mapKey = `${delta.guildId}\0${delta.year}\0${delta.userId}\0${delta.metricKey}\0${dimensionKey}`;
    const existing = merged.get(mapKey);
    const countAdd = delta.countDelta ?? 1;
    const valueAdd = delta.valueDelta ?? 0;
    if (existing) {
      existing.countDelta += countAdd;
      existing.valueDelta += valueAdd;
    } else {
      merged.set(mapKey, {
        guildId: delta.guildId,
        year: delta.year,
        userId: delta.userId,
        metricKey: delta.metricKey,
        dimensionKey,
        countDelta: countAdd,
        valueDelta: valueAdd,
      });
    }
  }

  if (merged.size === 0) {
    return;
  }

  // 主キー順で固定ソートして並列トランザクション間のデッドロックを防ぐ。
  const sortedEntries = [...merged.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const values: unknown[] = [];
  const placeholders: string[] = [];
  let paramIndex = 1;

  for (const [, row] of sortedEntries) {
    placeholders.push(
      `($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2}, $${paramIndex + 3}, $${paramIndex + 4}, $${paramIndex + 5}, $${paramIndex + 6}, CURRENT_TIMESTAMP)`,
    );
    values.push(
      row.guildId,
      row.year,
      row.userId,
      row.metricKey,
      row.dimensionKey,
      row.countDelta,
      row.valueDelta,
    );
    paramIndex += 7;
  }

  await pool.query(
    `
      INSERT INTO wrapped_metric_counters (
        guild_id, year, user_id, metric_key, dimension_key, count, total_value, updated_at
      ) VALUES ${placeholders.join(", ")}
      ON CONFLICT (guild_id, year, user_id, metric_key, dimension_key)
      DO UPDATE SET
        count = wrapped_metric_counters.count + EXCLUDED.count,
        total_value = wrapped_metric_counters.total_value + EXCLUDED.total_value,
        updated_at = CURRENT_TIMESTAMP
    `,
    values,
  );
}

export type InsertMessageStatsInput = {
  messageId: string;
  guildId: string;
  userId: string;
  channelId: string;
  parentChannelId: string | null;
  isThread: boolean;
  messageType: string;
  contentSnippet: string;
  replyToMessageId: string | null;
  replyToUserId: string | null;
  replyLatencySec: number | null;
  createdAt: Date;
  analysis: MessageAnalysisResult;
};

// 新規メッセージ詳細特徴量を保存し、実際に挿入された場合のみ true を返す。
export async function insertWrappedMessageStats(
  pool: PgQueryable,
  input: InsertMessageStatsInput,
): Promise<boolean> {
  const a = input.analysis;
  const snippet = input.contentSnippet.replace(/\s+/g, " ").trim().slice(0, MAX_SNIPPET_LENGTH);

  const res = await pool.query(
    `
      INSERT INTO wrapped_message_stats (
        message_id, guild_id, year, user_id, channel_id, parent_channel_id, is_thread, message_type,
        char_count, word_count, line_count, hiragana_count, katakana_count, kanji_count,
        ascii_letter_count, digit_count, symbol_count, question_mark_count, exclamation_mark_count,
        url_count, domains, attachment_count, attachment_bytes, image_count, video_count, audio_count,
        file_count, sticker_count, gif_count, custom_emoji_count, unicode_emoji_count, emojis,
        mention_user_count, mention_role_count, mention_everyone, mentioned_user_ids,
        reply_to_message_id, reply_to_user_id, reply_latency_sec, content_snippet,
        hour_jst, weekday_jst, month_jst, date_jst, is_late_night, tokens, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8,
        $9, $10, $11, $12, $13, $14,
        $15, $16, $17, $18, $19,
        $20, $21::jsonb, $22, $23, $24, $25, $26,
        $27, $28, $29, $30, $31, $32::jsonb,
        $33, $34, $35, $36::jsonb,
        $37, $38, $39, $40,
        $41, $42, $43, $44, $45, $46::jsonb, $47, CURRENT_TIMESTAMP
      )
      ON CONFLICT (message_id) DO NOTHING
    `,
    [
      input.messageId,
      input.guildId,
      a.yearJst,
      input.userId,
      input.channelId,
      input.parentChannelId,
      input.isThread,
      input.messageType,
      a.charCount,
      a.wordCount,
      a.lineCount,
      a.hiraganaCount,
      a.katakanaCount,
      a.kanjiCount,
      a.asciiLetterCount,
      a.digitCount,
      a.symbolCount,
      a.questionMarkCount,
      a.exclamationMarkCount,
      a.urlCount,
      JSON.stringify(a.domains),
      a.attachmentCount,
      a.attachmentBytes,
      a.imageCount,
      a.videoCount,
      a.audioCount,
      a.fileCount,
      a.stickerCount,
      a.gifCount,
      a.customEmojiCount,
      a.unicodeEmojiCount,
      JSON.stringify(a.emojis),
      a.mentionUserCount,
      a.mentionRoleCount,
      a.mentionEveryone,
      JSON.stringify(a.mentionedUserIds),
      input.replyToMessageId,
      input.replyToUserId,
      input.replyLatencySec,
      snippet,
      a.hourJst,
      a.weekdayJst,
      a.monthJst,
      a.dateJst,
      a.isLateNight,
      JSON.stringify(a.tokens),
      input.createdAt.toISOString(),
    ],
  );
  return (res.rowCount ?? 0) > 0;
}

// 既存かつ未削除のメッセージ行のみ編集回数・本文・語句を更新する（導入前挿入・削除後復活を防止）。
export async function updateWrappedMessageOnEdit(
  pool: PgQueryable,
  input: { messageId: string; charCount: number; wordCount: number; contentSnippet: string; tokens: readonly string[] },
): Promise<void> {
  const snippet = input.contentSnippet.replace(/\s+/g, " ").trim().slice(0, MAX_SNIPPET_LENGTH);
  await pool.query(
    `
      UPDATE wrapped_message_stats
      SET edit_count = edit_count + 1,
          char_count = $2,
          word_count = $3,
          content_snippet = $4,
          tokens = $5::jsonb,
          updated_at = CURRENT_TIMESTAMP
      WHERE message_id = $1
        AND NOT is_deleted
    `,
    [input.messageId, input.charCount, input.wordCount, snippet, JSON.stringify(input.tokens)],
  );
}

// メッセージ削除フラグを更新し、削除済み本文のスニペットと語句を消去する。
export async function markWrappedMessagesDeleted(
  pool: PgQueryable,
  messageIds: readonly string[],
): Promise<void> {
  if (messageIds.length === 0) {
    return;
  }
  await pool.query(
    `
      UPDATE wrapped_message_stats
      SET is_deleted = true,
          content_snippet = '',
          tokens = '[]'::jsonb,
          updated_at = CURRENT_TIMESTAMP
      WHERE message_id = ANY($1::text[])
    `,
    [messageIds],
  );
}

// メッセージに対するリアクション増減数を反映する。
export async function adjustWrappedMessageReactionCount(
  pool: PgQueryable,
  messageId: string,
  delta: number,
): Promise<void> {
  await pool.query(
    `
      UPDATE wrapped_message_stats
      SET reaction_received_count = GREATEST(0, reaction_received_count + $2),
          updated_at = CURRENT_TIMESTAMP
      WHERE message_id = $1
    `,
    [messageId, delta],
  );
}

// メッセージの全リアクション削除時にカウンタを 0 へ戻す。
export async function resetWrappedMessageReactionCount(
  pool: PgQueryable,
  messageId: string,
): Promise<void> {
  await pool.query(
    `
      UPDATE wrapped_message_stats
      SET reaction_received_count = 0, updated_at = CURRENT_TIMESTAMP
      WHERE message_id = $1
    `,
    [messageId],
  );
}

export type InsertReactionEventInput = {
  guildId: string;
  year: number;
  userId: string;
  messageAuthorId: string | null;
  channelId: string;
  messageId: string;
  emojiKey: string;
  emojiName: string;
  isCustom: boolean;
  action: "add" | "remove";
  latencySec: number | null;
  occurredAt: Date;
};

export async function insertWrappedReactionEvent(
  pool: PgQueryable,
  input: InsertReactionEventInput,
): Promise<void> {
  await pool.query(
    `
      INSERT INTO wrapped_reaction_events (
        guild_id, year, user_id, message_author_id, channel_id, message_id,
        emoji_key, emoji_name, is_custom, action, latency_sec, occurred_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
    `,
    [
      input.guildId,
      input.year,
      input.userId,
      input.messageAuthorId,
      input.channelId,
      input.messageId,
      input.emojiKey,
      input.emojiName,
      input.isCustom,
      input.action,
      input.latencySec,
      input.occurredAt.toISOString(),
    ],
  );
}

export type InsertInteractionEventInput = {
  guildId: string;
  year: number;
  userId: string;
  channelId: string | null;
  interactionKind: string;
  commandName: string;
  subcommandName: string;
  customId: string;
  occurredAt: Date;
  meta: Record<string, unknown>;
};

export async function insertWrappedInteractionEvent(
  pool: PgQueryable,
  input: InsertInteractionEventInput,
): Promise<void> {
  await pool.query(
    `
      INSERT INTO wrapped_interaction_events (
        guild_id, year, user_id, channel_id, interaction_kind,
        command_name, subcommand_name, custom_id, occurred_at, meta
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
    `,
    [
      input.guildId,
      input.year,
      input.userId,
      input.channelId,
      input.interactionKind,
      input.commandName,
      input.subcommandName,
      input.customId,
      input.occurredAt.toISOString(),
      JSON.stringify(input.meta),
    ],
  );
}
