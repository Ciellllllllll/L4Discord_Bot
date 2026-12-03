import type { PreviewDocument } from "../shared/previewDocument.js";
import { collectPreviewTranslationSegments, isSummaryTarget } from "../shared/previewTranslationGate.js";
import {
  fetchYouTubeVideoDescription,
  type YouTubeReplyTarget,
  type YouTubeSourceFetchOptions,
} from "./youtubePreviewSource.js";

type SummaryDescriptionOptions = YouTubeSourceFetchOptions & {
  summaryDescription?: string;
  summaryTarget?: YouTubeReplyTarget;
};

/**
 * 要約のために AI へ渡す説明文を決める。
 * Discord の Embed から作ったカードは説明文が途中で切れていることがあるので、
 * 要約するときだけ YouTube Data API から取得する。取得できなければ手元の説明文を使う。
 */
export async function resolveSummaryDescription(
  document: PreviewDocument,
  options: SummaryDescriptionOptions,
): Promise<string | undefined> {
  const { summaryTarget, summaryDescription } = options;
  if (!summaryTarget) {
    return summaryDescription;
  }
  const displayed = collectPreviewTranslationSegments(document).description ?? "";
  if (!isSummaryTarget("description", displayed)) {
    return summaryDescription;
  }

  return await fetchYouTubeVideoDescription(summaryTarget, options) ?? summaryDescription;
}
