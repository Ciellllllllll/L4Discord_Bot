import type { VcRankingRepository } from "../adapters/legacyDb/vcRankingRepository.js";
import type { VcTemporaryChannelManager } from "../features/vc/vcTemporaryChannelManager.js";
import type { AiProviderRouter } from "../features/ai/aiProviderRouter.js";
import type { CancelPendingModmailReplies, LinkAppealToDetecterIncident } from "../features/appeals/appealHandlers.js";
import type { TranslateYouTubeWatcherPreview } from "../features/youtubeWatcher/adhdYouTubeExpansion.js";
import type { TicketUsageQueries } from "../features/tickets/ticketUsageStats.js";
import type { WrappedLegacyQueries } from "../features/wrapped/wrappedLegacyMerge.js";
import type { CoreDeps } from "../core/deps.js";
import type { FeatureRegistry } from "../core/featureRegistry.js";

// BotContext は最下層の依存 (CoreDeps) に、機能固有の実装を組み立て時に足した型。
export type BotContext = CoreDeps & {
  /** 機能モジュールの入口。index.ts で組み立てる。 */
  features: FeatureRegistry;
  aiRouter: AiProviderRouter;
  vcRanking: VcRankingRepository;
  vcTemp: VcTemporaryChannelManager;
  /** 異議申し立ての解決時に、modmail 側の保留返信をキャンセルする実装 */
  cancelPendingModmailReplies: CancelPendingModmailReplies;
  /** 異議申し立ての受付時に、detecter 側の検知記録へ結び付ける実装 */
  linkAppealToDetecterIncident: LinkAppealToDetecterIncident;
  /** YouTube 監視通知のプレビュー文書を翻訳する実装 */
  translateYouTubeWatcherPreview: TranslateYouTubeWatcherPreview;
  /** チケット利用集計で、modmail・appeals 側の読み取り専用集計を呼ぶ実装 */
  ticketUsageQueries: TicketUsageQueries;
  /** 年間まとめ集計で、他機能の読み取り専用集計を呼ぶ実装 */
  wrappedLegacyQueries: WrappedLegacyQueries;
};

// FeatureRegistry を組み立てる前に用意する依存。features の配線漏れを型で防ぐ。
export type BotContextDeps = Omit<BotContext, "features">;
