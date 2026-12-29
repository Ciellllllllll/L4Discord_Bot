export type KuromojiToken = {
  surface: string;
  pos: [string, string, string, string];
  cType: string;
  cForm: string;
  lemma: string;
  reading: string;
  pronunciation: string;
  isKnown: boolean;
};

export type SenryuCandidate = {
  kamigo: string;
  nakashichi: string;
  shimogo: string;
  formatted: string;
    // 各句の実モーラ数（スコアリング・ログ用。許容検出時は 5,7,5 と一致しないことがある）

  moraUsed: [number, number, number];
};

export type SenryuRecord = {
  id?: string;
  guildId: string;
  channelId: string;
  messageId: string;
  authorId: string;
  kamigo: string;
  nakashichi: string;
  shimogo: string;
  formatted: string;
  sourceContent: string;
  spoiler: boolean;
  detectedAt: string;
};

export type SavedSenryuRecord = SenryuRecord & { id: string };
