import {
  ButtonStyle,
  ComponentType,
  type APIActionRowComponent,
  type APIButtonComponent,
  type APIComponentInContainer,
  type APIContainerComponent,
  type APIMediaGalleryComponent,
  type APIMessageTopLevelComponent,
  type APISectionComponent,
  type APITextDisplayComponent,
} from "discord.js";
import type {
  PreviewBlock,
  PreviewDocument,
  PreviewMediaBlock,
  PreviewTextBlock,
  PreviewTextPart,
} from "./previewDocument.js";
import {
  isSummaryTarget,
  type PreviewDocumentTranslations,
  type TranslationDecision,
} from "./previewTranslationGate.js";

export const PREVIEW_SHOW_ORIGINAL_ID = "preview:show-original";
export const PREVIEW_SHOW_TRANSLATION_ID = "preview:show-translation";
export const PREVIEW_SUMMARY_ID = "preview:summary";

const PREVIEW_TEXT_COMPONENT_ID_BASE = 2_140_000_000;
const PREVIEW_ATTRIBUTION_COMPONENT_ID = 2_140_000_100;
/** Discord のリンクボタンの URL の上限。超えるとメッセージ全体が拒否される */
const MAX_LINK_BUTTON_URL_LENGTH = 512;

export type PreviewDisplayMode = "translation" | "original";

function normalizedText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function usefulDecision(
  original: string,
  decision: TranslationDecision | undefined,
): decision is TranslationDecision {
  return decision?.shouldTranslate === true
    && normalizedText(decision.translatedText).length > 0
    && normalizedText(decision.translatedText) !== normalizedText(original);
}

function translatedPartText(
  part: PreviewTextPart,
  translations: PreviewDocumentTranslations,
  mode: PreviewDisplayMode,
): string {
  if (mode === "original" || part.translationKey === undefined) return part.text;
  const decision = translations.translations[part.translationKey];
  return usefulDecision(part.text, decision) ? decision.translatedText : part.text;
}

function renderPart(
  part: PreviewTextPart,
  translations: PreviewDocumentTranslations,
  mode: PreviewDisplayMode,
): string {
  const text = translatedPartText(part, translations, mode);
  return part.strong ? `**${text}**` : text;
}

function renderTextBlock(
  block: PreviewTextBlock,
  translations: PreviewDocumentTranslations,
  mode: PreviewDisplayMode,
): string {
  return block.lines
    .map((line) => `${line.prefix ?? ""}${line.parts.map((part) => renderPart(part, translations, mode)).join("")}`)
    .join("\n")
    .slice(0, 4_000);
}

function hasUsefulTranslationInBlocks(
  blocks: readonly PreviewBlock[],
  translations: PreviewDocumentTranslations,
): boolean {
  return blocks.some((block) => block.type === "text" && block.lines.some((line) => (
    line.parts.some((part) => (
      part.translationKey !== undefined
      && usefulDecision(part.text, translations.translations[part.translationKey])
    ))
  )));
}

/** 表示する訳文に、長い説明文の要約が含まれるか */
function hasSummaryInBlocks(
  blocks: readonly PreviewBlock[],
  translations: PreviewDocumentTranslations,
): boolean {
  return blocks.some((block) => block.type === "text" && block.lines.some((line) => (
    line.parts.some((part) => (
      part.translationKey !== undefined
      && isSummaryTarget(part.translationKey, part.text)
      && usefulDecision(part.text, translations.translations[part.translationKey])
    ))
  )));
}

/** 表示切り替えボタンの文言。要約を含むカードでは、日本語の説明文でも意味が通るようにする */
function toggleLabel(mode: PreviewDisplayMode, summarized: boolean): string {
  if (mode === "translation") {
    return "原文を表示";
  }
  return summarized ? "翻訳・要約を表示" : "翻訳を表示";
}

type RenderableBlock = {
  block: PreviewBlock;
  componentId: number;
};

type PreviewLayout = {
  blocks: RenderableBlock[];
  translated: boolean;
  summarized: boolean;
  attribution?: APITextDisplayComponent;
};

function preparePreviewLayout(
  document: PreviewDocument,
  translations: PreviewDocumentTranslations,
): PreviewLayout {
  const candidates = document.blocks
    .filter((block) => block.type !== "media" || block.items.length > 0)
    .slice(0, 9);
  const needsAttributionSlot = Boolean(translations.model?.trim())
    && hasUsefulTranslationInBlocks(candidates, translations);
  const selected = needsAttributionSlot ? candidates.slice(0, 8) : candidates;
  const translated = hasUsefulTranslationInBlocks(selected, translations);
  const summarized = hasSummaryInBlocks(selected, translations);
  const attribution = buildAttribution(translations.model, summarized);
  return {
    blocks: selected.map((block, index) => ({
      block,
      componentId: PREVIEW_TEXT_COMPONENT_ID_BASE + index,
    })),
    translated,
    summarized,
    ...(translated && attribution ? { attribution } : {}),
  };
}

export function hasUsefulPreviewTranslation(
  document: PreviewDocument,
  translations: PreviewDocumentTranslations,
): boolean {
  return preparePreviewLayout(document, translations).translated;
}

function buildTextComponent(
  block: PreviewTextBlock,
  translations: PreviewDocumentTranslations,
  mode: PreviewDisplayMode,
  componentId: number,
): APITextDisplayComponent | APISectionComponent {
  const display: APITextDisplayComponent = {
    type: ComponentType.TextDisplay,
    id: componentId,
    content: renderTextBlock(block, translations, mode),
  };
  if (!block.thumbnailUrl) return display;
  return {
    type: ComponentType.Section,
    components: [display],
    accessory: {
      type: ComponentType.Thumbnail,
      media: { url: block.thumbnailUrl },
      ...(block.thumbnailDescription
        ? { description: block.thumbnailDescription.slice(0, 1_024) }
        : {}),
      ...(block.thumbnailSpoiler ? { spoiler: true } : {}),
    },
  };
}

function buildMediaComponent(block: PreviewMediaBlock): APIMediaGalleryComponent {
  return {
    type: ComponentType.MediaGallery,
    items: block.items.slice(0, 10).map((item) => ({
      media: { url: item.url },
      ...(item.description ? { description: item.description.slice(0, 1_024) } : {}),
      ...(item.spoiler ? { spoiler: true } : {}),
    })),
  };
}

function buildAttribution(
  model: string | undefined,
  summarized: boolean,
): APITextDisplayComponent | undefined {
  const name = model?.trim();
  if (!name) return undefined;
  return {
    type: ComponentType.TextDisplay,
    id: PREVIEW_ATTRIBUTION_COMPONENT_ID,
    content: `-# この投稿は ${name.slice(0, 120)} によって${summarized ? "翻訳・要約" : "翻訳"}されました。Made by Ciel`,
  };
}

function buildActionRow(
  document: PreviewDocument,
  translated: boolean,
  summarized: boolean,
  mode: PreviewDisplayMode,
): APIActionRowComponent<APIButtonComponent> {
  const label = document.openLabel.trim() || (
    document.source === "x"
      ? "Xで開く"
      : document.source === "steam"
        ? "Steamで開く"
        : document.source === "github"
          ? "GitHubで開く"
          : document.source === "tiktok"
            ? "TikTokで開く"
            : document.source === "instagram"
              ? "Instagramで開く"
              : document.source === "web"
                ? "リンクを開く"
                : "YouTubeで開く"
  );
  const components: APIButtonComponent[] = [{
    type: ComponentType.Button,
    style: ButtonStyle.Link,
    label,
    url: document.url,
  }];
  // 長すぎる URL のボタンはカードごと送れなくなるので省く（開く先は本文やカードから辿れる）
  if (document.secondaryAction && document.secondaryAction.url.length <= MAX_LINK_BUTTON_URL_LENGTH) {
    components.push({
      type: ComponentType.Button,
      style: ButtonStyle.Link,
      label: document.secondaryAction.label,
      url: document.secondaryAction.url,
    });
  }
  if (translated) {
    components.push({
      type: ComponentType.Button,
      style: ButtonStyle.Secondary,
      label: toggleLabel(mode, summarized),
      custom_id: mode === "translation" ? PREVIEW_SHOW_ORIGINAL_ID : PREVIEW_SHOW_TRANSLATION_ID,
    });
  }
  // 要約するページは押されたときに開くボタン（先頭のボタン）の URL から決めるので、custom_id は固定でよい
  if (document.summaryAction) {
    components.push({
      type: ComponentType.Button,
      style: ButtonStyle.Primary,
      label: "AI要約",
      custom_id: PREVIEW_SUMMARY_ID,
    });
  }
  return { type: ComponentType.ActionRow, components };
}

function previewTextContents(
  document: PreviewDocument,
  translations: PreviewDocumentTranslations,
  mode: PreviewDisplayMode,
): Map<number, string> {
  const layout = preparePreviewLayout(document, translations);
  return new Map([
    ...layout.blocks.flatMap(({ block, componentId }) => (
      block.type === "text"
        ? [[componentId, renderTextBlock(block, translations, mode)] as const]
        : []
    )),
    ...(layout.attribution
      ? [[PREVIEW_ATTRIBUTION_COMPONENT_ID, layout.attribution.content] as const]
      : []),
  ]);
}

export function buildPreviewComponents(
  document: PreviewDocument,
  translations: PreviewDocumentTranslations,
  mode: PreviewDisplayMode = "translation",
): APIMessageTopLevelComponent[] {
  const layout = preparePreviewLayout(document, translations);
  const children: APIComponentInContainer[] = [
    ...layout.blocks.map(({ block, componentId }) => (
      block.type === "text"
        ? buildTextComponent(block, translations, mode, componentId)
        : buildMediaComponent(block)
    )),
    ...(layout.attribution ? [layout.attribution] : []),
    buildActionRow(document, layout.translated, layout.summarized, mode),
  ];
  const container: APIContainerComponent = {
    type: ComponentType.Container,
    components: children,
  };
  return [container];
}

export function patchPreviewTextComponents(
  currentComponents: readonly unknown[],
  document: PreviewDocument,
  translations: PreviewDocumentTranslations,
  mode: PreviewDisplayMode,
): APIMessageTopLevelComponent[] {
  const next = structuredClone(currentComponents) as Array<Record<string, unknown>>;
  const desiredContents = previewTextContents(document, translations, mode);
  const { summarized } = preparePreviewLayout(document, translations);

  const patch = (component: Record<string, unknown>): void => {
    if (component.type === ComponentType.TextDisplay && typeof component.id === "number") {
      const content = desiredContents.get(component.id);
      if (content !== undefined) component.content = content;
    }
    if (
      component.type === ComponentType.Button
      && (component.custom_id === PREVIEW_SHOW_ORIGINAL_ID || component.custom_id === PREVIEW_SHOW_TRANSLATION_ID)
    ) {
      component.custom_id = mode === "translation" ? PREVIEW_SHOW_ORIGINAL_ID : PREVIEW_SHOW_TRANSLATION_ID;
      component.label = toggleLabel(mode, summarized);
    }
    if (Array.isArray(component.components)) {
      for (const child of component.components) {
        if (child && typeof child === "object") patch(child as Record<string, unknown>);
      }
    }
  };

  for (const component of next) patch(component);
  return next as unknown as APIMessageTopLevelComponent[];
}
