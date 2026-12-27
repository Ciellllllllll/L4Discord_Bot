import { queryUserTimeoutIncidentCountInRange } from "../features/detecter/detecterIncidentRepo.js";
import {
  queryLegacyMessageRankCountRows,
  queryLegacyMessageStatsRows,
} from "../features/messageLog/messageLogLegacyStats.js";
import { queryUserSenryuCountInRange } from "../features/senryu/senryuRepository.js";
import { queryTopUserStampUsageRows } from "../features/stamps/stampUsageStore.js";
import {
  queryYearlyServerVoiceSecondsRows,
  queryYearlyUserVoiceSessionRows,
} from "../features/vc/vcYearlyStatsQuery.js";
import type { WrappedLegacyQueries } from "../features/wrapped/wrappedLegacyMerge.js";

// wrapped は他機能を直接 import しない。BotContext を組み立てる index.ts が
// この束縛を wrappedLegacyQueries に入れる。
export const botWrappedLegacyQueries: WrappedLegacyQueries = {
  queryLegacyMessageStatsRows,
  queryLegacyMessageRankCountRows,
  queryYearlyServerVoiceSecondsRows,
  queryYearlyUserVoiceSessionRows,
  queryTopUserStampUsageRows,
  queryUserSenryuCountInRange,
  queryUserTimeoutIncidentCountInRange,
};
