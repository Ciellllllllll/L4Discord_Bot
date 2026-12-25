import assert from "node:assert/strict";
import { createPgPool, quotePgIdent } from "../../core/db/postgres.js";
import { getOptionalPostgresTestUrl } from "../../test/postgresTestEnv.js";
import { ensurePostgresPacchiSchema } from "./pacchiSchema.js";
import { PACCHI_BATCH_ROW_LIMIT } from "./postgresPacchiBatchWrites.js";
import { PostgresPacchiRepository } from "./postgresPacchiRepository.js";
import type { PacchiExportData, PacchiLearnedEmoji, PacchiLexiconInput } from "./pacchiTypes.js";

async function countRows(
  pool: Awaited<ReturnType<typeof createPgPool>>,
  table: string,
  guildId: string,
): Promise<number> {
  const result = await pool.query<{ count: string }>(
    `SELECT COUNT(*) AS count FROM ${table} WHERE guild_id = $1`,
    [guildId],
  );
  return Number(result.rows[0]?.count ?? 0);
}

async function assertLearnAggregatesDuplicates(
  repo: PostgresPacchiRepository,
  pool: Awaited<ReturnType<typeof createPgPool>>,
): Promise<void> {
  const guildId = "batch-learn";
  const boundaryWords = Array.from({ length: PACCHI_BATCH_ROW_LIMIT }, (_, index) => `語-${index}`);
  const words = ["重複語", "重複語", "重複語", "二回語", "二回語", ...boundaryWords];

  await repo.learn(guildId, words, "繰り返す文");
  await repo.learn(guildId, ["重複語", "追加語"], "繰り返す文");

  const selected = [
    "重複語",
    "二回語",
    "追加語",
    boundaryWords[0]!,
    boundaryWords[boundaryWords.length - 1]!,
  ];
  const rows = (
    await pool.query<{ word: string; count: number }>(
      "SELECT word, count FROM pacchi_words WHERE guild_id = $1 AND word = ANY($2::text[])",
      [guildId, selected],
    )
  ).rows;
  const counts = Object.fromEntries(rows.map((row) => [row.word, Number(row.count)]));
  assert.deepEqual(counts, {
    重複語: 4,
    二回語: 2,
    追加語: 1,
    [boundaryWords[0]!]: 1,
    [boundaryWords[boundaryWords.length - 1]!]: 1,
  });
  assert.equal(await countRows(pool, "pacchi_words", guildId), PACCHI_BATCH_ROW_LIMIT + 3);

  const phrases = (
    await pool.query<{ phrase: string; count: number }>(
      "SELECT phrase, count FROM pacchi_phrases WHERE guild_id = $1",
      [guildId],
    )
  ).rows;
  assert.deepEqual(phrases.map((row) => [row.phrase, Number(row.count)]), [["繰り返す文", 2]]);
}

async function assertLearnEmojisAggregatesDuplicates(
  repo: PostgresPacchiRepository,
  pool: Awaited<ReturnType<typeof createPgPool>>,
): Promise<void> {
  const guildId = "batch-emoji";
  await repo.learnEmojis(guildId, [
    { key: "dup", kind: "unicode", display: "first" },
    { key: "dup", kind: "custom", display: "second" },
  ]);
  await repo.learnEmojis(guildId, [{ key: "dup", kind: "sticker", display: "third" }]);
  const dupRows = (
    await pool.query<{ emoji_key: string; kind: string; display: string; count: number }>(
      "SELECT emoji_key, kind, display, count FROM pacchi_emojis WHERE guild_id = $1",
      [guildId],
    )
  ).rows;
  assert.deepEqual(dupRows, [{ emoji_key: "dup", kind: "unicode", display: "third", count: 3 }]);

  const bulkGuildId = "batch-emoji-bulk";
  const bulkEmojis: PacchiLearnedEmoji[] = Array.from(
    { length: PACCHI_BATCH_ROW_LIMIT },
    (_, index) => ({
      key: `e-${index}`,
      kind: "unicode",
      display: `d-${index}`,
    }),
  );
  bulkEmojis.push(
    { key: "dup-bulk", kind: "unicode", display: "first" },
    { key: "dup-bulk", kind: "custom", display: "second" },
    { key: "single-bulk", kind: "custom", display: "only" },
  );
  await repo.learnEmojis(bulkGuildId, bulkEmojis);

  assert.equal(await countRows(pool, "pacchi_emojis", bulkGuildId), PACCHI_BATCH_ROW_LIMIT + 2);
  const bulkRows = (
    await pool.query<{ emoji_key: string; kind: string; display: string; count: number }>(
      `SELECT emoji_key, kind, display, count FROM pacchi_emojis
       WHERE guild_id = $1 AND emoji_key = ANY($2::text[]) ORDER BY emoji_key`,
      [bulkGuildId, ["dup-bulk", "single-bulk"]],
    )
  ).rows;
  assert.deepEqual(bulkRows, [
    { emoji_key: "dup-bulk", kind: "unicode", display: "second", count: 2 },
    { emoji_key: "single-bulk", kind: "custom", display: "only", count: 1 },
  ]);
}

async function assertLearnMorphAggregatesDuplicates(
  repo: PostgresPacchiRepository,
  pool: Awaited<ReturnType<typeof createPgPool>>,
): Promise<void> {
  const guildId = "batch-morph";
  const tokens: PacchiLexiconInput[] = [
    {
      surface: "猫A",
      base: "猫",
      reading: "ネコ1",
      pos: ["名詞"],
      isProperNoun: false,
      isOov: false,
      source: "s1",
    },
    {
      surface: "猫B",
      base: "猫",
      reading: "ネコ2",
      pos: ["名詞"],
      isProperNoun: true,
      isOov: false,
      source: "s2",
    },
    {
      surface: "猫B",
      base: "猫",
      reading: "ネコ2",
      pos: ["名詞"],
      isProperNoun: false,
      isOov: true,
      source: "s3",
    },
    {
      surface: "犬",
      base: "犬",
      reading: "イヌ",
      pos: ["名詞"],
      isProperNoun: false,
      isOov: true,
      source: "s4",
    },
    {
      surface: "空",
      base: "",
      reading: "クウ",
      pos: ["名詞"],
      isProperNoun: false,
      isOov: false,
      source: "s5",
    },
  ];
  await repo.learnMorph(guildId, tokens);

  const cat = (
    await pool.query<{
      surface: string;
      reading: string;
      is_proper_noun: boolean;
      is_oov: boolean;
      source: string;
      count: number;
    }>(
      `SELECT surface, reading, is_proper_noun, is_oov, source, count
       FROM pacchi_lexicon WHERE guild_id = $1 AND base = '猫' AND pos_json = '["名詞"]'`,
      [guildId],
    )
  ).rows;
  assert.deepEqual(cat, [
    { surface: "猫B", reading: "ネコ2", is_proper_noun: false, is_oov: true, source: "s3", count: 3 },
  ]);
  assert.equal(await countRows(pool, "pacchi_lexicon", guildId), 3);

  const dictionaryRows = (
    await pool.query<{ surface: string; reading: string; reason: string; count: number }>(
      `SELECT surface, reading, reason, count FROM pacchi_user_dictionary_entries
       WHERE guild_id = $1 ORDER BY surface`,
      [guildId],
    )
  ).rows;
  assert.deepEqual(
    Object.fromEntries(
      dictionaryRows.map((row) => [
        row.surface,
        { reading: row.reading, reason: row.reason, count: Number(row.count) },
      ]),
    ),
    {
      犬: { reading: "イヌ", reason: "oov", count: 1 },
      猫B: { reading: "ネコ2", reason: "oov", count: 2 },
    },
  );

  const cooccurrenceRows = (
    await pool.query<{ word_a: string; word_b: string; count: number }>(
      "SELECT word_a, word_b, count FROM pacchi_cooccurrences WHERE guild_id = $1",
      [guildId],
    )
  ).rows;
  assert.deepEqual(cooccurrenceRows, [{ word_a: "犬", word_b: "猫", count: 1 }]);

  // 語彙のチャンク境界超えと、同じ競合キーの回数合算を確認する。
  const bulkGuildId = "batch-morph-lexicon";
  const bulkTokens: PacchiLexiconInput[] = Array.from(
    { length: PACCHI_BATCH_ROW_LIMIT },
    (_, index) => ({
      surface: `語彙${index}`,
      base: "大量",
      reading: `ヨミ${index}`,
      pos: ["名詞", `p${index}`],
      isProperNoun: false,
      isOov: false,
      source: "bulk",
    }),
  );
  bulkTokens.push(
    {
      surface: "重複1",
      base: "大量",
      reading: "重複ヨミ1",
      pos: ["名詞", "dup"],
      isProperNoun: false,
      isOov: false,
      source: "dup1",
    },
    {
      surface: "重複2",
      base: "大量",
      reading: "重複ヨミ2",
      pos: ["名詞", "dup"],
      isProperNoun: false,
      isOov: false,
      source: "dup2",
    },
  );
  await repo.learnMorph(bulkGuildId, bulkTokens);
  assert.equal(await countRows(pool, "pacchi_lexicon", bulkGuildId), PACCHI_BATCH_ROW_LIMIT + 1);
  assert.equal(await countRows(pool, "pacchi_cooccurrences", bulkGuildId), 0);
  const bulkDup = (
    await pool.query<{ surface: string; reading: string; source: string; count: number }>(
      `SELECT surface, reading, source, count
       FROM pacchi_lexicon WHERE guild_id = $1 AND base = '大量' AND pos_json = '["名詞","dup"]'`,
      [bulkGuildId],
    )
  ).rows;
  assert.deepEqual(bulkDup, [{ surface: "重複2", reading: "重複ヨミ2", source: "dup2", count: 2 }]);

  // 共起の全組み合わせがチャンク境界を超える件数でも保存されることを確認する。
  const pairsGuildId = "batch-morph-pairs";
  let pairBaseCount = 2;
  while ((pairBaseCount * (pairBaseCount - 1)) / 2 <= PACCHI_BATCH_ROW_LIMIT) {
    pairBaseCount += 1;
  }
  const pairTokens: PacchiLexiconInput[] = Array.from({ length: pairBaseCount }, (_, index) => ({
    surface: `共起語${index}`,
    base: `共起語基${String(index).padStart(3, "0")}`,
    reading: `キョウキ${index}`,
    pos: ["名詞"],
    isProperNoun: false,
    isOov: false,
    source: "bulk",
  }));
  await repo.learnMorph(pairsGuildId, pairTokens);
  const expectedPairs = (pairBaseCount * (pairBaseCount - 1)) / 2;
  assert.equal(await countRows(pool, "pacchi_cooccurrences", pairsGuildId), expectedPairs);
  assert.equal(await countRows(pool, "pacchi_lexicon", pairsGuildId), pairBaseCount);
  const onePair = (
    await pool.query<{ count: number }>(
      `SELECT count FROM pacchi_cooccurrences
       WHERE guild_id = $1 AND word_a = '共起語基000' AND word_b = '共起語基001'`,
      [pairsGuildId],
    )
  ).rows;
  assert.deepEqual(onePair, [{ count: 1 }]);
}

function buildDuplicateImportData(): PacchiExportData {
  return {
    version: 1,
    exportedAt: "2026-01-01T00:00:00.000Z",
    words: [
      { word: "重複語", count: 2 },
      { word: "重複語", count: 3 },
      { word: "一語", count: 0 },
    ],
    phrases: [
      { phrase: "重複文", count: 2 },
      { phrase: "重複文", count: 3 },
      { phrase: "一文", count: 0 },
    ],
    emojis: [
      { key: "dup", kind: "unicode", display: "first", count: 2 },
      { key: "dup", kind: "custom", display: "second", count: 3 },
      { key: "single", kind: "sticker", display: "only", count: 0 },
    ],
    lexicon: [
      {
        surface: "猫1",
        base: "猫",
        reading: "ネコ1",
        pos: ["名詞"],
        isProperNoun: false,
        isOov: false,
        source: "s1",
        count: 2,
      },
      {
        surface: "猫2",
        base: "猫",
        reading: "ネコ2",
        pos: ["名詞"],
        isProperNoun: true,
        isOov: false,
        source: "s2",
        count: 3,
      },
    ],
    cooccurrences: [
      { wordA: "b", wordB: "a", count: 2 },
      { wordA: "a", wordB: "b", count: 3 },
      { wordA: "c", wordB: "a", count: 0 },
    ],
    userDictionaryEntries: [
      { surface: "猫", reading: "ネコ", reason: "proper_noun", count: 2 },
      { surface: "猫", reading: "ネコ", reason: "oov", count: 3 },
      { surface: "犬", reading: "イヌ", reason: "oov", count: 0 },
    ],
    sentencePatterns: [
      {
        surfacePattern: "{NOUN}かも",
        slots: ["NOUN", "FIRST"],
        ending: "かも",
        sourceKind: "s1",
        safeLevel: 3,
        count: 2,
      },
      {
        surfacePattern: "{NOUN}かも",
        slots: ["NOUN", "SECOND"],
        ending: "違う",
        sourceKind: "s2",
        safeLevel: 1,
        count: 3,
      },
    ],
    settings: {
      enabled: false,
      defaultTalkEnabled: true,
      defaultLearnEnabled: false,
      speakRate: "high",
      cooldownSeconds: 30,
    },
    ngWords: ["batch-ng-a", "batch-ng-a", "batch-ng-b"],
  };
}

function buildChunkImportData(): PacchiExportData {
  const rowCount = PACCHI_BATCH_ROW_LIMIT + 2;
  return {
    version: 1,
    exportedAt: "2026-01-01T00:00:00.000Z",
    words: Array.from({ length: rowCount }, (_, index) => ({
      word: `chunk-word-${index}`,
      count: 1,
    })),
    phrases: Array.from({ length: rowCount }, (_, index) => ({
      phrase: `chunk-phrase-${index}`,
      count: 1,
    })),
    emojis: Array.from({ length: rowCount }, (_, index) => ({
      key: `chunk-emoji-${index}`,
      kind: "unicode" as const,
      display: `chunk-display-${index}`,
      count: 1,
    })),
    lexicon: Array.from({ length: rowCount }, (_, index) => ({
      surface: `chunk-surface-${index}`,
      base: `chunk-base-${index}`,
      reading: `chunk-reading-${index}`,
      pos: ["名詞"],
      isProperNoun: false,
      isOov: false,
      source: "chunk",
      count: 1,
    })),
    cooccurrences: Array.from({ length: rowCount }, (_, index) => ({
      wordA: `chunk-pair-${String(index).padStart(4, "0")}-a`,
      wordB: `chunk-pair-${String(index).padStart(4, "0")}-b`,
      count: 1,
    })),
    userDictionaryEntries: Array.from({ length: rowCount }, (_, index) => ({
      surface: `chunk-dict-${index}`,
      reading: `chunk-yomi-${index}`,
      reason: "oov",
      count: 1,
    })),
    sentencePatterns: Array.from({ length: rowCount }, (_, index) => ({
      surfacePattern: `{NOUN}chunk-${index}`,
      slots: ["NOUN"],
      ending: `chunk-ending-${index}`,
      sourceKind: "chunk",
      safeLevel: 1,
      count: 1,
    })),
    settings: null,
    ngWords: Array.from({ length: rowCount }, (_, index) => `chunk-ng-${index}`),
  };
}

async function assertImportAggregatesDuplicates(
  repo: PostgresPacchiRepository,
  pool: Awaited<ReturnType<typeof createPgPool>>,
): Promise<void> {
  const guildId = "batch-import-dup";
  const data = buildDuplicateImportData();
  const result = await repo.importData(guildId, data);
  assert.deepEqual(result, {
    words: 3,
    phrases: 3,
    emojis: 3,
    lexicon: 2,
    cooccurrences: 3,
    userDictionaryEntries: 3,
    sentencePatterns: 2,
  });

  const settings = (
    await pool.query<{
      enabled: boolean;
      default_talk_enabled: boolean;
      default_learn_enabled: boolean;
      speak_rate: string;
      cooldown_seconds: number;
    }>(
      `SELECT enabled, default_talk_enabled, default_learn_enabled, speak_rate, cooldown_seconds
       FROM pacchi_settings WHERE guild_id = $1`,
      [guildId],
    )
  ).rows;
  assert.deepEqual(settings, [
    {
      enabled: false,
      default_talk_enabled: true,
      default_learn_enabled: false,
      speak_rate: "high",
      cooldown_seconds: 30,
    },
  ]);

  const wordRows = (
    await pool.query<{ word: string; count: number }>(
      "SELECT word, count FROM pacchi_words WHERE guild_id = $1",
      [guildId],
    )
  ).rows;
  assert.equal(wordRows.length, 2);
  assert.deepEqual(
    Object.fromEntries(wordRows.map((row) => [row.word, Number(row.count)])),
    { 一語: 1, 重複語: 5 },
  );
  const phraseRows = (
    await pool.query<{ phrase: string; count: number }>(
      "SELECT phrase, count FROM pacchi_phrases WHERE guild_id = $1",
      [guildId],
    )
  ).rows;
  assert.equal(phraseRows.length, 2);
  assert.deepEqual(
    Object.fromEntries(phraseRows.map((row) => [row.phrase, Number(row.count)])),
    { 一文: 1, 重複文: 5 },
  );
  const emojiRows = (
    await pool.query<{ emoji_key: string; kind: string; display: string; count: number }>(
      `SELECT emoji_key, kind, display, count FROM pacchi_emojis
       WHERE guild_id = $1 ORDER BY emoji_key`,
      [guildId],
    )
  ).rows;
  assert.deepEqual(emojiRows, [
    { emoji_key: "dup", kind: "unicode", display: "second", count: 5 },
    { emoji_key: "single", kind: "sticker", display: "only", count: 1 },
  ]);

  const lexiconRows = (
    await pool.query<{
      surface: string;
      reading: string;
      is_proper_noun: boolean;
      is_oov: boolean;
      source: string;
      count: number;
    }>(
      `SELECT surface, reading, is_proper_noun, is_oov, source, count
       FROM pacchi_lexicon WHERE guild_id = $1`,
      [guildId],
    )
  ).rows;
  assert.deepEqual(lexiconRows, [
    { surface: "猫2", reading: "ネコ2", is_proper_noun: true, is_oov: false, source: "s2", count: 5 },
  ]);

  const cooccurrenceRows = (
    await pool.query<{ word_a: string; word_b: string; count: number }>(
      `SELECT word_a, word_b, count FROM pacchi_cooccurrences
       WHERE guild_id = $1 ORDER BY word_a, word_b`,
      [guildId],
    )
  ).rows;
  assert.deepEqual(cooccurrenceRows, [
    { word_a: "a", word_b: "b", count: 5 },
    { word_a: "a", word_b: "c", count: 1 },
  ]);

  const dictionaryRows = (
    await pool.query<{ surface: string; reading: string; reason: string; count: number }>(
      `SELECT surface, reading, reason, count FROM pacchi_user_dictionary_entries
       WHERE guild_id = $1 ORDER BY surface`,
      [guildId],
    )
  ).rows;
  assert.deepEqual(
    Object.fromEntries(
      dictionaryRows.map((row) => [
        row.surface,
        { reading: row.reading, reason: row.reason, count: Number(row.count) },
      ]),
    ),
    {
      犬: { reading: "イヌ", reason: "oov", count: 1 },
      猫: { reading: "ネコ", reason: "oov", count: 5 },
    },
  );

  const patternRows = (
    await pool.query<{
      surface_pattern: string;
      slots_json: string;
      ending: string;
      source_kind: string;
      count: number;
      safe_level: number;
    }>(
      `SELECT surface_pattern, slots_json, ending, source_kind, count, safe_level
       FROM pacchi_sentence_patterns WHERE guild_id = $1`,
      [guildId],
    )
  ).rows;
  assert.deepEqual(patternRows, [
    {
      surface_pattern: "{NOUN}かも",
      slots_json: '["NOUN","FIRST"]',
      ending: "かも",
      source_kind: "s1",
      count: 5,
      safe_level: 1,
    },
  ]);

  const ngRows = (
    await pool.query<{ word: string; count: string }>(
      `SELECT word, COUNT(*) AS count FROM pacchi_ng_words
       WHERE word = ANY($1::text[]) GROUP BY word ORDER BY word`,
      [["batch-ng-a", "batch-ng-b"]],
    )
  ).rows;
  assert.deepEqual(
    ngRows.map((row) => [row.word, Number(row.count)]),
    [
      ["batch-ng-a", 1],
      ["batch-ng-b", 1],
    ],
  );
}

async function assertImportCrossesChunkBoundary(
  repo: PostgresPacchiRepository,
  pool: Awaited<ReturnType<typeof createPgPool>>,
): Promise<void> {
  const guildId = "batch-import-chunk";
  const data = buildChunkImportData();
  const rowCount = PACCHI_BATCH_ROW_LIMIT + 2;
  const result = await repo.importData(guildId, data);
  assert.deepEqual(result, {
    words: rowCount,
    phrases: rowCount,
    emojis: rowCount,
    lexicon: rowCount,
    cooccurrences: rowCount,
    userDictionaryEntries: rowCount,
    sentencePatterns: rowCount,
  });

  const tables = [
    "pacchi_words",
    "pacchi_phrases",
    "pacchi_emojis",
    "pacchi_lexicon",
    "pacchi_cooccurrences",
    "pacchi_user_dictionary_entries",
    "pacchi_sentence_patterns",
  ];
  for (const table of tables) {
    assert.equal(await countRows(pool, table, guildId), rowCount, table);
  }
  const ngCount = Number(
    (
      await pool.query<{ count: string }>(
        "SELECT COUNT(*) AS count FROM pacchi_ng_words WHERE word LIKE 'chunk-ng-%'",
      )
    ).rows[0]?.count ?? 0,
  );
  assert.equal(ngCount, rowCount);
  const settings = await repo.getSettings(guildId);
  assert.equal(settings.enabled, true);
  assert.equal(settings.defaultLearnEnabled, true);
}

async function run(): Promise<void> {
  const connectionString = getOptionalPostgresTestUrl(
    "TEST_DATABASE_URL",
    "postgresPacchiBatchWrites.spec.ts",
  );
  if (!connectionString) {
    return;
  }
  const schemaName = `pacchi_batch_spec_${process.pid}_${Date.now()}`;
  const pool = await createPgPool(connectionString, schemaName);
  try {
    await ensurePostgresPacchiSchema(pool);
    const repo = new PostgresPacchiRepository(pool);
    await assertLearnAggregatesDuplicates(repo, pool);
    await assertLearnEmojisAggregatesDuplicates(repo, pool);
    await assertLearnMorphAggregatesDuplicates(repo, pool);
    await assertImportAggregatesDuplicates(repo, pool);
    await assertImportCrossesChunkBoundary(repo, pool);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schemaName)} CASCADE`);
    await pool.end();
  }
}

void run()
  .then(() => {
    console.log("postgresPacchiBatchWrites.spec.ts: all available assertions passed");
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
