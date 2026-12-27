import type { CoreDeps } from "../core/deps.js";
import type { AiProviderRouter } from "../features/ai/aiProviderRouter.js";
import { translatePreviewDocument } from "../features/linkPreviews/shared/previewTranslationGate.js";
import type { TranslateYouTubeWatcherPreview } from "../features/youtubeWatcher/adhdYouTubeExpansion.js";

type YouTubeWatcherTranslationWiringDeps = Pick<CoreDeps, "config" | "log"> & {
  aiRouter: AiProviderRouter;
};

// youtubeWatcher は ai を直接 import しない。BotContext を組み立てる index.ts が
// aiRouter を束縛した翻訳関数を作って translateYouTubeWatcherPreview に入れる。
export function createYouTubeWatcherPreviewTranslator(
  deps: YouTubeWatcherTranslationWiringDeps,
): TranslateYouTubeWatcherPreview {
  return (document, guildId) => translatePreviewDocument(document, {
    config: deps.config,
    log: deps.log,
    router: deps.aiRouter,
    guildId: guildId ?? deps.config.GUILD_ID,
  });
}
