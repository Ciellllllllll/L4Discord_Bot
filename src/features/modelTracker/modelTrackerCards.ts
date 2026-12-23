import {
  ComponentType,
  escapeMarkdown,
  MessageFlags,
  SeparatorSpacingSize,
  type APIContainerComponent,
  type APIMessageTopLevelComponent,
  type APITextDisplayComponent,
  type MessageMentionOptions,
} from "discord.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { vendorAccentColor, vendorLabel, vendorLogoUrl } from "./modelTrackerVendors.js";

// 1通に並べるモデルの上限。モデル ID は大きな見出しで出すため、多すぎると画面を占領する。
const MAX_LISTED_MODELS = 10;
// モデル一覧と表示名の行の文字数の上限。Discord はメッセージ内の文字の合計を4000字までに制限するため、
// 見出し・検出日時・フッターの分を残す。超えると送信自体が失敗する。
const MAX_MODEL_LIST_LENGTH = 2500;
const MAX_MODEL_NAMES_LENGTH = 500;

// 1回の確認で見つかった、同じ情報源・同じ会社の新しいモデル。通知はこの単位で1通にする。
export type NewModelGroup = {
  vendor: string;
  sourceLabel: string;
  sourceBadge: string;
  models: TrackedModel[];
};

// channel.send にそのまま渡せる、Components V2 の通知メッセージ。
export type NewModelsMessage = {
  flags: MessageFlags.IsComponentsV2;
  components: APIMessageTopLevelComponent[];
  allowedMentions: MessageMentionOptions;
};

/** 新しいモデルを会社ごとにまとめる。見つかった順を保つ。 */
export function groupNewModels(
  source: Pick<ModelTrackerSource, "label" | "badge">,
  models: readonly TrackedModel[],
): NewModelGroup[] {
  const groups = new Map<string, NewModelGroup>();
  for (const model of models) {
    const group = groups.get(model.vendor);
    if (group) {
      group.models.push(model);
      continue;
    }
    groups.set(model.vendor, {
      vendor: model.vendor,
      sourceLabel: source.label,
      sourceBadge: source.badge,
      models: [model],
    });
  }
  return [...groups.values()];
}

function textDisplay(content: string): APITextDisplayComponent {
  return { type: ComponentType.TextDisplay, content };
}

/** モデル ID を大きな見出しで並べる。リンクがあればリンクにする。上限を超えた分は件数だけ示す。 */
function formatModelList(models: readonly TrackedModel[]): string {
  const lines: string[] = [];
  let listLength = 0;
  for (const model of models.slice(0, MAX_LISTED_MODELS)) {
    const id = escapeMarkdown(model.modelId);
    const line = model.url ? `### • [${id}](${model.url})` : `### • ${id}`;
    if (listLength + line.length + 1 > MAX_MODEL_LIST_LENGTH) {
      break;
    }
    lines.push(line);
    listLength += line.length + 1;
  }

  const hiddenCount = models.length - lines.length;
  if (hiddenCount > 0) {
    lines.push(`ほか ${hiddenCount} 件`);
  }
  return lines.join("\n");
}

/** 表示名（情報源が持っていれば）を、小さい文字で1行にまとめる。無ければ null。 */
function formatModelNames(models: readonly TrackedModel[]): string | null {
  const names = models
    .slice(0, MAX_LISTED_MODELS)
    .map((model) => model.name)
    .filter((name): name is string => Boolean(name));
  if (names.length === 0) {
    return null;
  }
  return `-# ${escapeMarkdown(names.join(" · ")).slice(0, MAX_MODEL_NAMES_LENGTH)}`;
}

/**
 * 新しいモデルの通知メッセージ（Components V2）。
 * 左に会社の色の帯、右上に会社のロゴを置いたカードにする。roleId があれば、カードの上でメンションする。
 * discoveredAt は Bot が見つけた時刻（公式の発表日ではない）。
 */
export function buildNewModelsMessage(
  group: NewModelGroup,
  discoveredAt: Date,
  roleId: string | null,
): NewModelsMessage {
  // カードの上半分: 見出し・検出日時と情報源・情報源の種類
  const title = `${vendorLabel(group.vendor)} の新しいモデル`;
  const unixSeconds = Math.floor(discoveredAt.getTime() / 1000);
  const headerTexts = [
    textDisplay(`# ${title}`),
    textDisplay(
      `**検出:** <t:${unixSeconds}:f> ・ \`${group.sourceLabel}\`\n\`${group.sourceBadge}\``,
    ),
  ];

  // ロゴがある会社は、見出しの右にロゴを置く（Section の右側の画像）
  const logoUrl = vendorLogoUrl(group.vendor);
  const header: APIContainerComponent["components"] = logoUrl
    ? [{
      type: ComponentType.Section,
      components: headerTexts,
      accessory: { type: ComponentType.Thumbnail, media: { url: logoUrl } },
    }]
    : headerTexts;

  // カードの下半分: モデルの一覧・表示名・区切り線・フッター
  const modelNames = formatModelNames(group.models);
  const container: APIContainerComponent = {
    type: ComponentType.Container,
    accent_color: vendorAccentColor(group.vendor),
    components: [
      ...header,
      textDisplay(formatModelList(group.models)),
      ...(modelNames ? [textDisplay(modelNames)] : []),
      { type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small },
      textDisplay("-# AI Model Tracker ・ 10分ごとに各社の公開情報を確認しています"),
    ],
  };

  // メンションはカードの上の行に置く（Components V2 のメッセージは本文を持てないため）
  const components: APIMessageTopLevelComponent[] = roleId
    ? [textDisplay(`<@&${roleId}> — ${title}`), container]
    : [container];
  return {
    flags: MessageFlags.IsComponentsV2,
    components,
    allowedMentions: roleId ? { roles: [roleId] } : { parse: [] },
  };
}
