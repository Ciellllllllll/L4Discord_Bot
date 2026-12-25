import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type {
  PacchiCooccurrenceExportEntry,
  PacchiEmojiKind,
  PacchiLexiconExportEntry,
  PacchiSentencePatternExportEntry,
  PacchiUserDictionaryExportEntry,
} from "./pacchiTypes.js";

// PostgreSQL のパラメータ数上限を避けるため、1回の INSERT で送る行数の上限。
export const PACCHI_BATCH_ROW_LIMIT = 1000;

export type PacchiWordWrite = { word: string; count: number };
export type PacchiPhraseWrite = { phrase: string; count: number };
export type PacchiEmojiWrite = {
  key: string;
  kind: PacchiEmojiKind;
  display: string;
  count: number;
};

async function runChunked<T>(
  rows: readonly T[],
  insertChunk: (chunk: readonly T[]) => Promise<unknown>,
): Promise<void> {
  // 大量データでも配列パラメーターが大きくなりすぎないよう、上限行数ごとに分けて実行する。
  for (let offset = 0; offset < rows.length; offset += PACCHI_BATCH_ROW_LIMIT) {
    await insertChunk(rows.slice(offset, offset + PACCHI_BATCH_ROW_LIMIT));
  }
}

// 単語をまとめて保存する。同じ単語は回数を合算し、競合キーが1文の中で重複しないようにする。
export async function upsertPacchiWords(
  client: PoolClient,
  guildId: string,
  rows: readonly PacchiWordWrite[],
  now: string,
): Promise<void> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.word, (counts.get(row.word) ?? 0) + row.count);
  }
  const aggregated = [...counts].map(([word, count]) => ({ word, count }));

  await runChunked(aggregated, async (chunk) => {
    await client.query(
      `INSERT INTO pacchi_words (id, guild_id, word, count, last_seen_at, created_at)
       SELECT batch.id, $1::text, batch.word, batch.word_count, $2::text, $2::text
       FROM unnest($3::text[], $4::text[], $5::integer[]) AS batch(id, word, word_count)
       ON CONFLICT (guild_id, word) DO UPDATE
       SET count = pacchi_words.count + excluded.count, last_seen_at = excluded.last_seen_at`,
      [
        guildId,
        now,
        chunk.map(() => randomUUID()),
        chunk.map((row) => row.word),
        chunk.map((row) => row.count),
      ],
    );
  });
}

// 決まり文句をまとめて保存する。同じ文句は回数を合算する。
export async function upsertPacchiPhrases(
  client: PoolClient,
  guildId: string,
  rows: readonly PacchiPhraseWrite[],
  now: string,
): Promise<void> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.phrase, (counts.get(row.phrase) ?? 0) + row.count);
  }
  const aggregated = [...counts].map(([phrase, count]) => ({ phrase, count }));

  await runChunked(aggregated, async (chunk) => {
    await client.query(
      `INSERT INTO pacchi_phrases (id, guild_id, phrase, count, last_seen_at, created_at)
       SELECT batch.id, $1::text, batch.phrase, batch.phrase_count, $2::text, $2::text
       FROM unnest($3::text[], $4::text[], $5::integer[]) AS batch(id, phrase, phrase_count)
       ON CONFLICT (guild_id, phrase) DO UPDATE
       SET count = pacchi_phrases.count + excluded.count, last_seen_at = excluded.last_seen_at`,
      [
        guildId,
        now,
        chunk.map(() => randomUUID()),
        chunk.map((row) => row.phrase),
        chunk.map((row) => row.count),
      ],
    );
  });
}

// 絵文字をまとめて保存する。同じキーは回数を合算し、表示内容は最後の入力で上書きする。
// 種類は新しく作るときだけ最初の入力を使い、既存行の種類は変えない。
export async function upsertPacchiEmojis(
  client: PoolClient,
  guildId: string,
  rows: readonly PacchiEmojiWrite[],
  now: string,
): Promise<void> {
  const aggregated = new Map<string, PacchiEmojiWrite>();
  for (const row of rows) {
    const current = aggregated.get(row.key);
    if (current) {
      current.count += row.count;
      current.display = row.display;
    } else {
      aggregated.set(row.key, { ...row });
    }
  }

  await runChunked([...aggregated.values()], async (chunk) => {
    await client.query(
      `INSERT INTO pacchi_emojis
        (id, guild_id, emoji_key, kind, display, count, last_seen_at, created_at)
       SELECT batch.id, $1::text, batch.emoji_key, batch.kind, batch.display,
         batch.emoji_count, $2::text, $2::text
       FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::integer[])
         AS batch(id, emoji_key, kind, display, emoji_count)
       ON CONFLICT (guild_id, emoji_key) DO UPDATE
       SET count = pacchi_emojis.count + excluded.count,
         display = excluded.display,
         last_seen_at = excluded.last_seen_at`,
      [
        guildId,
        now,
        chunk.map(() => randomUUID()),
        chunk.map((row) => row.key),
        chunk.map((row) => row.kind),
        chunk.map((row) => row.display),
        chunk.map((row) => row.count),
      ],
    );
  });
}

// 語彙をまとめて保存する。同じ base と品詞の語は回数を合算し、surface などは最後の入力で上書きする。
export async function upsertPacchiLexicon(
  client: PoolClient,
  guildId: string,
  rows: readonly PacchiLexiconExportEntry[],
  now: string,
): Promise<void> {
  const aggregated = new Map<string, PacchiLexiconExportEntry>();
  for (const row of rows) {
    const key = JSON.stringify([row.base, row.pos]);
    const current = aggregated.get(key);
    if (current) {
      current.surface = row.surface;
      current.reading = row.reading;
      current.isProperNoun = row.isProperNoun;
      current.isOov = row.isOov;
      current.source = row.source;
      current.count += row.count;
    } else {
      aggregated.set(key, { ...row });
    }
  }

  await runChunked([...aggregated.values()], async (chunk) => {
    await client.query(
      `INSERT INTO pacchi_lexicon
        (id, guild_id, surface, base, reading, pos_json, is_proper_noun, is_oov,
         source, count, last_seen_at, created_at)
       SELECT batch.id, $1::text, batch.surface, batch.base, batch.reading,
         batch.pos_json, batch.is_proper_noun, batch.is_oov, batch.source,
         batch.lexicon_count, $2::text, $2::text
       FROM unnest(
         $3::text[], $4::text[], $5::text[], $6::text[], $7::text[],
         $8::boolean[], $9::boolean[], $10::text[], $11::integer[]
       ) AS batch(
         id, surface, base, reading, pos_json, is_proper_noun, is_oov,
         source, lexicon_count
       )
       ON CONFLICT (guild_id, base, pos_json) DO UPDATE
       SET surface = excluded.surface,
         reading = excluded.reading,
         is_proper_noun = excluded.is_proper_noun,
         is_oov = excluded.is_oov,
         source = excluded.source,
         count = pacchi_lexicon.count + excluded.count,
         last_seen_at = excluded.last_seen_at`,
      [
        guildId,
        now,
        chunk.map(() => randomUUID()),
        chunk.map((row) => row.surface),
        chunk.map((row) => row.base),
        chunk.map((row) => row.reading),
        chunk.map((row) => JSON.stringify(row.pos)),
        chunk.map((row) => row.isProperNoun),
        chunk.map((row) => row.isOov),
        chunk.map((row) => row.source),
        chunk.map((row) => row.count),
      ],
    );
  });
}

// 共起をまとめて保存する。単語の並び順をそろえ、同じ組み合わせは回数を合算する。
export async function upsertPacchiCooccurrences(
  client: PoolClient,
  guildId: string,
  rows: readonly PacchiCooccurrenceExportEntry[],
  now: string,
): Promise<void> {
  const aggregated = new Map<string, PacchiCooccurrenceExportEntry>();
  for (const row of rows) {
    const wordA = row.wordA <= row.wordB ? row.wordA : row.wordB;
    const wordB = row.wordA <= row.wordB ? row.wordB : row.wordA;
    const key = JSON.stringify([wordA, wordB]);
    const current = aggregated.get(key);
    if (current) {
      current.count += row.count;
    } else {
      aggregated.set(key, { wordA, wordB, count: row.count });
    }
  }

  await runChunked([...aggregated.values()], async (chunk) => {
    await client.query(
      `INSERT INTO pacchi_cooccurrences
        (id, guild_id, word_a, word_b, count, last_seen_at, created_at)
       SELECT batch.id, $1::text, batch.word_a, batch.word_b,
         batch.pair_count, $2::text, $2::text
       FROM unnest($3::text[], $4::text[], $5::text[], $6::integer[])
         AS batch(id, word_a, word_b, pair_count)
       ON CONFLICT (guild_id, word_a, word_b) DO UPDATE
       SET count = pacchi_cooccurrences.count + excluded.count,
         last_seen_at = excluded.last_seen_at`,
      [
        guildId,
        now,
        chunk.map(() => randomUUID()),
        chunk.map((row) => row.wordA),
        chunk.map((row) => row.wordB),
        chunk.map((row) => row.count),
      ],
    );
  });
}

// ユーザー辞書をまとめて保存する。同じ surface と reading は回数を合算し、理由は最後の入力で上書きする。
export async function upsertPacchiUserDictionaryEntries(
  client: PoolClient,
  guildId: string,
  rows: readonly PacchiUserDictionaryExportEntry[],
  now: string,
): Promise<void> {
  const aggregated = new Map<string, PacchiUserDictionaryExportEntry>();
  for (const row of rows) {
    const key = JSON.stringify([row.surface, row.reading]);
    const current = aggregated.get(key);
    if (current) {
      current.reason = row.reason;
      current.count += row.count;
    } else {
      aggregated.set(key, { ...row });
    }
  }

  await runChunked([...aggregated.values()], async (chunk) => {
    await client.query(
      `INSERT INTO pacchi_user_dictionary_entries
        (id, guild_id, surface, reading, reason, count, last_seen_at, created_at)
       SELECT batch.id, $1::text, batch.surface, batch.reading, batch.reason,
         batch.entry_count, $2::text, $2::text
       FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::integer[])
         AS batch(id, surface, reading, reason, entry_count)
       ON CONFLICT (guild_id, surface, reading) DO UPDATE
       SET reason = excluded.reason,
         count = pacchi_user_dictionary_entries.count + excluded.count,
         last_seen_at = excluded.last_seen_at`,
      [
        guildId,
        now,
        chunk.map(() => randomUUID()),
        chunk.map((row) => row.surface),
        chunk.map((row) => row.reading),
        chunk.map((row) => row.reason),
        chunk.map((row) => row.count),
      ],
    );
  });
}

// 文型をまとめて保存する。同じ文型は回数を合算し、安全度は最小値を残す。
// スロットや終わり方は新しく作るときだけ最初の入力を使う。
export async function upsertPacchiSentencePatterns(
  client: PoolClient,
  guildId: string,
  rows: readonly PacchiSentencePatternExportEntry[],
  now: string,
): Promise<void> {
  const aggregated = new Map<string, PacchiSentencePatternExportEntry>();
  for (const row of rows) {
    const current = aggregated.get(row.surfacePattern);
    if (current) {
      current.count += row.count;
      current.safeLevel = Math.min(current.safeLevel, row.safeLevel);
    } else {
      aggregated.set(row.surfacePattern, { ...row });
    }
  }

  await runChunked([...aggregated.values()], async (chunk) => {
    await client.query(
      `INSERT INTO pacchi_sentence_patterns
        (id, guild_id, surface_pattern, slots_json, ending, source_kind,
         count, safe_level, created_at)
       SELECT batch.id, $1::text, batch.surface_pattern, batch.slots_json,
         batch.ending, batch.source_kind, batch.pattern_count, batch.safe_level,
         $2::text
       FROM unnest(
         $3::text[], $4::text[], $5::text[], $6::text[], $7::text[],
         $8::integer[], $9::integer[]
       ) AS batch(
         id, surface_pattern, slots_json, ending, source_kind,
         pattern_count, safe_level
       )
       ON CONFLICT (guild_id, surface_pattern) DO UPDATE
       SET count = pacchi_sentence_patterns.count + excluded.count,
         safe_level = LEAST(
           pacchi_sentence_patterns.safe_level, excluded.safe_level
         )`,
      [
        guildId,
        now,
        chunk.map(() => randomUUID()),
        chunk.map((row) => row.surfacePattern),
        chunk.map((row) => JSON.stringify(row.slots)),
        chunk.map((row) => row.ending),
        chunk.map((row) => row.sourceKind),
        chunk.map((row) => row.count),
        chunk.map((row) => row.safeLevel),
      ],
    );
  });
}

// NG ワードをまとめて保存する。同じワードは1行にまとめ、既存のワードは変更しない。
export async function insertPacchiNgWords(
  client: PoolClient,
  words: readonly string[],
  now: string,
): Promise<void> {
  await runChunked([...new Set(words)], async (chunk) => {
    await client.query(
      `INSERT INTO pacchi_ng_words (id, word, created_at)
       SELECT batch.id, batch.word, $1::text
       FROM unnest($2::text[], $3::text[]) AS batch(id, word)
       ON CONFLICT (word) DO NOTHING`,
      [now, chunk.map(() => randomUUID()), chunk],
    );
  });
}
