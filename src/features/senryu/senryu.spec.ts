import assert from "node:assert/strict";
import type { Message } from "discord.js";
import {
  capLongCharacterRuns,
  containsDiscordTokens,
  containsSpoiler,
  countAmbiguousInReading,
  countMora,
  isPureAsciiText,
  normalizeSenryuText,
  replySenryu,
  SENRYU_MAX_SAME_CHARACTER_RUN,
  stripSpoilerMarkers,
} from "./senryuText.js";
import {
  expandUnknownKatakanaTokens,
  fetchKuromojiTokens,
  initKuromojiTokenizer,
} from "./senryuKuromoji.js";
import {
  buildSenryuAiReviewUserBlock,
  parseSenryuAiReviewVerdict,
} from "./senryuAiReview.js";
import {
  extractAll575,
  pickSenryuCandidate,
  senryuCandidate575MismatchScore,
} from "./senryuDetector.js";
import { senryuCandidateMatchesJsHaiku575 } from "./senryuJsHaikuVerify.js";
import { buildSenryuReviewContextExcerpt } from "./senryuReviewContext.js";
import type { KuromojiToken } from "./senryuTypes.js";

function tok(
  surface: string,
  reading: string,
  pos: [string, string, string, string] = ["名詞", "一般", "*", "*"],
): KuromojiToken {
  return {
    surface,
    pos,
    cType: "*",
    cForm: "*",
    lemma: surface,
    reading,
    pronunciation: reading,
    isKnown: true,
  };
}

async function detectSenryuText(content: string): Promise<string | null> {
  const normalized = capLongCharacterRuns(normalizeSenryuText(content));
  const raw = await fetchKuromojiTokens(normalized);
  const tokens = await expandUnknownKatakanaTokens(raw, fetchKuromojiTokens);
  return pickSenryuCandidate(tokens, { moraTolerance: 0, bestCandidate: true })?.formatted ?? null;
}

async function run(): Promise<void> {
  assert.equal(containsDiscordTokens("hello https://x.com/y"), true);
  assert.equal(containsDiscordTokens("hello"), false);
  assert.equal(containsDiscordTokens("<@123>"), true);
  assert.equal(containsDiscordTokens("<#456>"), true);
  assert.equal(containsDiscordTokens("<@&789>"), true);
  assert.equal(containsDiscordTokens("plain"), false);
  assert.equal(containsDiscordTokens("a <:name:123456789012345678>"), true);

  assert.equal(containsSpoiler("||x||"), true);
  assert.equal(stripSpoilerMarkers("||abc||def"), "abcdef");
  assert.equal(stripSpoilerMarkers("||a|| ||b||"), "a b");

  assert.equal(countMora("シャ"), 1);
  assert.equal(countMora("キョウ"), 2);

  assert.equal(countAmbiguousInReading("ガッキー"), 2);

  assert.equal(normalizeSenryuText("ねこが、すき"), "ねこがすき");
  assert.equal(normalizeSenryuText("ねこが,すき"), "ねこがすき");
  assert.equal(normalizeSenryuText("ねこが すき"), "ねこがすき");
  assert.equal(normalizeSenryuText("ねこが　すき"), "ねこがすき");

  // 純 ASCII だけを解析前のスキップ対象にする。全角英数や日本語混じりは対象外。
  assert.equal(isPureAsciiText("hello"), true);
  assert.equal(isPureAsciiText("const x = 1;\nconsole.log(x);"), true);
  assert.equal(isPureAsciiText("a".repeat(1900)), true);
  assert.equal(isPureAsciiText("ＡＢＣ"), false);
  assert.equal(isPureAsciiText("古池やABC"), false);

  const runLimit = SENRYU_MAX_SAME_CHARACTER_RUN;
  assert.equal(runLimit, 128);
  const shortRun = "ア".repeat(runLimit);
  assert.equal(capLongCharacterRuns(shortRun), shortRun);
  assert.equal(capLongCharacterRuns("ア".repeat(runLimit + 1)), `${shortRun}ж가ア`);
  assert.equal(
    capLongCharacterRuns("ア".repeat(runLimit * 2 + 1)),
    `${shortRun}ж가${shortRun}ж가ア`,
  );
  const mixedRun = `${"ア".repeat(runLimit)}${"あ".repeat(runLimit)}`;
  assert.equal(capLongCharacterRuns(mixedRun), mixedRun);
  assert.equal(
    capLongCharacterRuns("😀".repeat(runLimit + 1)),
    `${"😀".repeat(runLimit)}ж가😀`,
  );
  const longHiragana = "あ".repeat(runLimit + 1);
  assert.equal(capLongCharacterRuns(longHiragana), longHiragana);
  const longKanji = "東".repeat(runLimit + 1);
  assert.equal(capLongCharacterRuns(longKanji), longKanji);
  const longKanjiNumeric = "二".repeat(runLimit + 1);
  assert.equal(
    capLongCharacterRuns(longKanjiNumeric),
    `${"二".repeat(runLimit)}ж가二`,
  );
  const longCyrillic = "ж".repeat(runLimit + 1);
  assert.equal(
    capLongCharacterRuns(longCyrillic),
    `${"ж".repeat(runLimit)}ж가ж`,
  );

  const five = "アイウエオ";
  const seven = "カキクケコアイ";
  const five2 = "サシスセソ";
  assert.equal(countMora(five), 5);
  assert.equal(countMora(seven), 7);
  assert.equal(countMora(five2), 5);

  // 区切りの「ж」は読みが無く読み飛ばし対象でもないため、5-7-5 の探索を切る。
  const delimiterTokens: KuromojiToken[] = [
    tok(five, five),
    tok("ж", "", ["名詞", "一般", "*", "*"]),
    tok("가", "", ["記号", "空白", "*", "*"]),
    tok(seven, seven),
    tok("ж", "", ["名詞", "一般", "*", "*"]),
    tok("가", "", ["記号", "空白", "*", "*"]),
    tok(five2, five2),
  ];
  assert.equal(extractAll575(delimiterTokens, 0).length, 0);

  const exactFirst = { moraTolerance: 0, bestCandidate: false } as const;
  const threePhrase = [tok(five, five), tok(seven, seven), tok(five2, five2)];
  const punctBetween: KuromojiToken[] = [
    tok(five, five),
    tok("、", "", ["記号", "読点", "*", "*"]),
    tok(seven, seven),
    tok(" ", "", ["記号", "空白", "*", "*"]),
    tok(five2, five2),
  ];
  assert.ok(extractAll575(punctBetween).length >= 1);
  assert.equal(pickSenryuCandidate(punctBetween, exactFirst)?.formatted, `${five} ${seven} ${five2}`);

  const first575 = pickSenryuCandidate(threePhrase, exactFirst);
  assert.deepEqual(first575?.tokenSpan, { start: 0, end: 3 });
  assert.deepEqual(first575?.moraUsed, [5, 7, 5]);

  const threePhraseHiraSurface = [
    tok("あいうえお", "アイウエオ"),
    tok("かきくけこあい", "カキクケコアイ"),
    tok("さしすせそ", "サシスセソ"),
  ];
  const candJs = pickSenryuCandidate(threePhraseHiraSurface, exactFirst);
  assert.ok(candJs);
  assert.equal(senryuCandidateMatchesJsHaiku575(threePhraseHiraSurface, candJs), true);
  assert.equal(
    senryuCandidateMatchesJsHaiku575(threePhraseHiraSurface, {
      ...candJs,
      formatted: "ノノノ ノノノノノ ノノノ",
    }),
    false,
  );

  const fourMora = "アイウエ";
  assert.equal(countMora(fourMora), 4);
  const looseOpen: KuromojiToken[] = [
    tok(fourMora, fourMora),
    tok(seven, seven),
    tok(five2, five2),
  ];
  assert.equal(extractAll575(looseOpen, 0).length, 0);
  const looseCandidates = extractAll575(looseOpen, 1);
  assert.ok(looseCandidates.length >= 1);
  assert.deepEqual(looseCandidates[0]!.moraUsed, [4, 7, 5]);
  assert.equal(senryuCandidate575MismatchScore(looseCandidates[0]!), 1);

  const twoExact: KuromojiToken[] = [
    ...looseOpen,
    tok("ノ", "ノ"),
    tok(five, five),
    tok(seven, seven),
    tok(five2, five2),
  ];
  const pickLooseFirst = pickSenryuCandidate(twoExact, { moraTolerance: 1, bestCandidate: false });
  assert.equal(pickLooseFirst?.tokenSpan.start, 0);
  const pickBest = pickSenryuCandidate(twoExact, { moraTolerance: 1, bestCandidate: true });
  assert.equal(pickBest?.tokenSpan.start, 4);
  assert.deepEqual(pickBest?.moraUsed, [5, 7, 5]);
  assert.equal(senryuCandidate575MismatchScore(pickBest!), 0);

  const pad = "0".repeat(120);
  const needle = `${five}${seven}${five2}`;
  const longNorm = `${pad}${needle}${pad}`;
  const excerpt = buildSenryuReviewContextExcerpt(longNorm, {
    kamigo: five,
    nakashichi: seven,
    shimogo: five2,
    formatted: `${five} ${seven} ${five2}`,
    tokenSpan: { start: 0, end: 3 },
    moraUsed: [5, 7, 5],
  });
  assert.ok(excerpt.includes(needle));
  assert.ok(excerpt.length < longNorm.length);

  const excerptFallback = buildSenryuReviewContextExcerpt("まったく別", {
    kamigo: five,
    nakashichi: seven,
    shimogo: five2,
    formatted: `${five} ${seven} ${five2}`,
    tokenSpan: { start: 0, end: 3 },
    moraUsed: [5, 7, 5],
  });
  assert.ok(excerptFallback.length > 0);

  const twoCandidates: KuromojiToken[] = [
    ...threePhrase,
    tok("ノ", "ノ"),
    tok(five, five),
    tok(seven, seven),
    tok(five2, five2),
  ];
  const multi = extractAll575(twoCandidates);
  assert.ok(multi.length >= 2);
  assert.deepEqual(multi[1]?.tokenSpan, { start: 4, end: 7 });

  assert.equal(parseSenryuAiReviewVerdict('{"verdict":"accept"}'), "accept");
  assert.equal(parseSenryuAiReviewVerdict("```json\n{\"verdict\":\"reject\"}\n```"), "reject");
  assert.equal(parseSenryuAiReviewVerdict("not json"), null);

  const reviewUser = buildSenryuAiReviewUserBlock("近傍だけ", threePhrase, {
    kamigo: five,
    nakashichi: seven,
    shimogo: five2,
    formatted: `${five} ${seven} ${five2}`,
    tokenSpan: { start: 0, end: 3 },
    moraUsed: [5, 7, 5],
  });
  assert.ok(reviewUser.includes("上句:"));
  assert.ok(reviewUser.includes("周辺文脈"));

  let replied = "";
  const fakeMessage = {
    reply: async (opts: { content: string }) => {
      replied = opts.content;
    },
  } as unknown as Message;
  await replySenryu(
    fakeMessage,
    {
      kamigo: "a",
      nakashichi: "b",
      shimogo: "c",
      formatted: "a b c",
      tokenSpan: { start: 0, end: 0 },
      moraUsed: [1, 1, 1],
    },
    false,
  );
  assert.ok(replied.includes("川柳を検出しました"));
  assert.ok(replied.includes("「a b c」"));

  await replySenryu(
    fakeMessage,
    {
      kamigo: "a",
      nakashichi: "b",
      shimogo: "c",
      formatted: "a b c",
      tokenSpan: { start: 0, end: 0 },
      moraUsed: [1, 1, 1],
    },
    true,
  );
  assert.ok(replied.includes("||"));

  await initKuromojiTokenizer(undefined, {
    info: () => undefined,
    error: () => undefined,
  } as never);
  const poem = "古池や蛙飛び込む水の音";
  assert.equal(await detectSenryuText(poem), "古池や 蛙飛び込む 水の音");
  // 純 ASCII は読みが付かず候補にならない。全角英数混じりは従来どおり候補になる。
  assert.equal(await detectSenryuText("hello"), null);
  assert.equal(await detectSenryuText("const x = 1;\nconsole.log(x);"), null);
  assert.equal(await detectSenryuText("ＡＢＣ１２３古池や蛙飛び込む水の音"), "古池や 蛙飛び込む 水の音");
  assert.equal(await detectSenryuText(`${poem}${"ア".repeat(200)}`), "古池や 蛙飛び込む 水の音");
  assert.equal(await detectSenryuText(`${"ア".repeat(200)}${poem}`), "古池や 蛙飛び込む 水の音");
  assert.equal(await detectSenryuText("古池やж가蛙飛び込むж가水の音"), null);
  assert.equal(
    await detectSenryuText(
      `古池や${"ア".repeat(200)}蛙飛び込む${"ア".repeat(200)}水の音`,
    ),
    null,
  );
  assert.equal(await detectSenryuText(`${"가".repeat(200)}${poem}`), "古池や 蛙飛び込む 水の音");
  assert.equal(
    await detectSenryuText(`古池や${"가".repeat(200)}蛙飛び込む水の音`),
    null,
  );
  const longHiraganaText = "ねこかえるあかとりあるくおおきいたぬき".repeat(8);
  assert.equal(capLongCharacterRuns(normalizeSenryuText(longHiraganaText)), longHiraganaText);
  assert.equal(
    await detectSenryuText(longHiraganaText),
    "ねこかえる あかとりあるく おおきいたぬき",
  );
  assert.equal(await detectSenryuText(`${poem}${"二".repeat(200)}`), "古池や 蛙飛び込む 水の音");
  const kanjiNumericResult = await detectSenryuText(`${"二".repeat(200)}${poem}`);
  assert.ok(kanjiNumericResult !== null);
  assert.equal(/[ж가]/.test(kanjiNumericResult), false);
  assert.equal(await detectSenryuText(`${"ж".repeat(200)}${poem}`), "古池や 蛙飛び込む 水の音");
  assert.equal(
    await detectSenryuText(`古池や${"ж".repeat(200)}蛙飛び込む水の音`),
    null,
  );

}

void run()
  .then(() => {
    console.log("senryu.spec.ts: all assertions passed");
  })
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
