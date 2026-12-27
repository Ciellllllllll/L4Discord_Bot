// タイプ診断で比べる指標。同じ順位の指標が並んだときは、先に書いたものを優先する。
export const ARCHETYPE_METRICS = [
  "streamSeconds",
  "lateNightRatio",
  "reactionsGiven",
  "aiQueryCount",
  "typingAbandonedRatio",
  "topGameSeconds",
  "voiceSeconds",
  "messageCount",
] as const;

export type ArchetypeMetric = (typeof ARCHETYPE_METRICS)[number];

// 指標ごとの「ユーザー ID → 年間の値」。
export type ArchetypeMetricValues = Record<ArchetypeMetric, ReadonlyMap<string, number>>;

export type Archetype = { title: string; reason: string };

const SECONDS_PER_HOUR = 3600;
// その指標に記録がある人の中で上位20%（人数が少なくても1位は必ず対象）なら、タイプの候補にする。
const ARCHETYPE_TOP_RATIO = 0.2;
// 発言が1日に均等に散らばっても深夜5時間分で約21%になるため、それより明らかに高い値を求める。
const MIN_LATE_NIGHT_RATIO = 0.3;

// 順位が高くても、値がこれより小さい指標は特徴とは言えないため候補から外す。
const MIN_METRIC_VALUES: Record<ArchetypeMetric, number> = {
  streamSeconds: 3 * SECONDS_PER_HOUR,
  lateNightRatio: MIN_LATE_NIGHT_RATIO,
  reactionsGiven: 50,
  aiQueryCount: 10,
  typingAbandonedRatio: 0.3,
  topGameSeconds: 10 * SECONDS_PER_HOUR,
  voiceSeconds: 10 * SECONDS_PER_HOUR,
  messageCount: 100,
};

const METRIC_ARCHETYPES: Record<ArchetypeMetric, Archetype> = {
  streamSeconds: {
    title: "L4の配信隊長",
    reason: "画面共有でみんなに景色を届け続けたエンターテイナー！",
  },
  lateNightRatio: {
    title: "真夜中の語り部",
    reason: "深夜0〜5時の発言率がとても高い夜型メンバーです。",
  },
  reactionsGiven: {
    title: "リアクション職人",
    reason: "的確な絵文字でサーバーを盛り上げる名バイプレイヤー！",
  },
  aiQueryCount: {
    title: "AIの相棒",
    reason: "BotのAI機能をとことん使いこなした探求者です。",
  },
  typingAbandonedRatio: {
    title: "熟考する詩人",
    reason: "入力しては消し、言葉を選び抜いてから発言する慎重派。",
  },
  topGameSeconds: {
    title: "ガチゲーマー",
    reason: "ゲームへの情熱がプレゼンス記録から溢れ出ています！",
  },
  voiceSeconds: {
    title: "VCの主",
    reason: "VCで長い時間を過ごした、通話に欠かせない存在でした！",
  },
  messageCount: {
    title: "L4のムードメーカー",
    reason: "圧倒的な発言量でサーバーの会話を牽引しました！",
  },
};

// 値がより大きい人の数から順位を求める。同じ値の人は同じ順位になる。候補の範囲外なら null を返す。
function findCandidateRank(values: ReadonlyMap<string, number>, ownValue: number): number | null {
  let higherCount = 0;
  let recordedCount = 0;
  for (const value of values.values()) {
    if (value > 0) {
      recordedCount += 1;
    }
    if (value > ownValue) {
      higherCount += 1;
    }
  }
  const rank = higherCount + 1;
  const worstAllowedRank = Math.max(1, Math.ceil(recordedCount * ARCHETYPE_TOP_RATIO));
  return rank <= worstAllowedRank ? rank : null;
}

// 年間まとめのタイプ診断。サーバー内の順位が最も高い指標を、その人の特徴として選ぶ。
export function determineArchetype(userId: string, metricValues: ArchetypeMetricValues): Archetype {
  // 候補になる順位と値を満たす指標から、最も順位が高いものを探す
  let bestMetric: ArchetypeMetric | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const metric of ARCHETYPE_METRICS) {
    const ownValue = metricValues[metric].get(userId) ?? 0;
    if (ownValue < MIN_METRIC_VALUES[metric]) {
      continue;
    }
    const rank = findCandidateRank(metricValues[metric], ownValue);
    if (rank !== null && rank < bestRank) {
      bestMetric = metric;
      bestRank = rank;
    }
  }

  if (bestMetric === null) {
    // 発言・通話・リアクションのどれも無い人を「交流を楽しむメンバー」と呼ばない
    const hasSocialActivity = [
      metricValues.messageCount,
      metricValues.voiceSeconds,
      metricValues.reactionsGiven,
    ].some((values) => (values.get(userId) ?? 0) > 0);
    if (!hasSocialActivity) {
      return {
        title: "静かなる観測者",
        reason: "まだ今年の活動記録が少ないようです。これから記録が増えていきます！",
      };
    }
    return {
      title: "バランス型レギュラー",
      reason: "チャットも交流もほどよく楽しむ、L4の安定メンバーです。",
    };
  }
  const lateNightRatio = metricValues.lateNightRatio.get(userId) ?? 0;
  if (bestMetric === "voiceSeconds" && lateNightRatio >= MIN_LATE_NIGHT_RATIO) {
    return { ...METRIC_ARCHETYPES.voiceSeconds, title: "深夜のVC住人" };
  }
  return METRIC_ARCHETYPES[bestMetric];
}
