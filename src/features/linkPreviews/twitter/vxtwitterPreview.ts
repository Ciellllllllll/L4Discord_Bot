import type { PreviewDocumentTranslations, TranslationDecision } from "../shared/previewTranslationGate.js";

export type VxTwitterTextTranslations = {
  model?: string;
  main?: TranslationDecision;
  quote?: TranslationDecision;
};

export function vxTwitterTranslationsToPreviewBundle(
  translations: VxTwitterTextTranslations | undefined,
): PreviewDocumentTranslations {
  return {
    ...(translations?.model ? { model: translations.model } : {}),
    translations: {
      ...(translations?.main ? { main: translations.main } : {}),
      ...(translations?.quote ? { quote: translations.quote } : {}),
    },
  };
}
