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
import { modelPageUrl, vendorLabel, vendorLogoUrl } from "./modelTrackerVendors.js";

// 1通に並べるモデルの上限。モデル ID は大きな見出しで出すため、多すぎると画面を占領する。
const MAX_LISTED_MODELS = 10;
// モデル一覧と表示名の行の文字数の上限。Discord はメッセージ内の文字の合計を4000字までに制限するため、
// 見出し・検出日時・フッターの分を残す。超えると送信自体が失敗する。
const MAX_MODEL_LIST_LENGTH = 2500;
const MAX_MODEL_NAMES_LENGTH = 500;

// 1回の確認で見つかった、同じ情報源・同じ会社の新しいモデル。通知はこの単位で1通にする。
// kind は、通常の新着・LEAK・LEAK 済みモデルの正式公開の区別。
export type NewModelGroup = {
  kind: "new" | "leak" | "release";
  vendor: string;
  sourceLabel: string;
  sourceBadge: string;
  models: TrackedModel[];
  // 正式公開のときだけ使う。もとの LEAK の照合キー（返信先の投稿を探すため）。
  leakKeys: string[];
};

// channel.send にそのまま渡せる、Components V2 の通知メッセージ。
export type NewModelsMessage = {
  flags: MessageFlags.IsComponentsV2;
  components: APIMessageTopLevelComponent[];
  allowedMentions: MessageMentionOptions;
};

/** 新しいモデルを会社ごとにまとめる。見つかった順を保つ。 */
export function groupNewModels(
  source: Pick<ModelTrackerSource, "label" | "badge" | "stage">,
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
      kind: source.stage === "leak" ? "leak" : "new",
      vendor: model.vendor,
      sourceLabel: source.label,
      sourceBadge: source.badge,
      models: [model],
      leakKeys: [],
    });
  }
  return [...groups.values()];
}

function textDisplay(content: string): APITextDisplayComponent {
  return { type: ComponentType.TextDisplay, content };
}

/** モデル ID を、リンク付きの大きな見出しで並べる。上限を超えた分は件数だけ示す。 */
function formatModelList(models: readonly TrackedModel[]): string {
  const lines: string[] = [];
  let listLength = 0;
  for (const model of models.slice(0, MAX_LISTED_MODELS)) {
    const id = escapeMarkdown(model.modelId);
    const line = `### • [${id}](${model.url ?? modelPageUrl(model.vendor, model.modelId)})`;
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

/** 検出日時を日本時間の文字列にする。枠付きの表示（`...`）の中では Discord の日時表記が使えないため。 */
function formatDiscoveredAt(discoveredAt: Date): string {
  const text = discoveredAt.toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo",
    dateStyle: "medium",
    timeStyle: "short",
  });
  return `${text} JST`;
}

/**
 * 新しいモデルの通知メッセージ（Components V2）。
 * 左に見出し・検出日時・モデルの一覧、右に会社のロゴを置く。roleId があれば、カードの上でメンションする。
 * discoveredAt は Bot が見つけた時刻（公式の発表日ではない）。
 */
export function buildNewModelsMessage(
  group: NewModelGroup,
  discoveredAt: Date,
  roleId: string | null,
): NewModelsMessage {
  // カードの本文: 見出し、検出日時と情報源、モデルの一覧（Section に入れられる文字の部品は3つまで）
  const titleSuffix = group.kind === "release" ? "のモデルが正式公開" : "の新しいモデル";
  const title = `${vendorLabel(group.vendor)} ${titleSuffix}`;
  const discoveredLine =
    `**検出:** \`${formatDiscoveredAt(discoveredAt)}\` \`${group.sourceLabel}\``;
  const modelTexts = [formatModelList(group.models), formatModelNames(group.models)];
  const bodyTexts = [
    textDisplay(`# ${title}`),
    textDisplay(`${discoveredLine}\n\`${group.sourceBadge}\``),
    textDisplay(modelTexts.filter(Boolean).join("\n")),
  ];

  // ロゴがある会社は、本文の右にロゴを置く（Section の右側の画像）
  const logoUrl = vendorLogoUrl(group.vendor);
  const body: APIContainerComponent["components"] = logoUrl
    ? [{
      type: ComponentType.Section,
      components: bodyTexts,
      accessory: { type: ComponentType.Thumbnail, media: { url: logoUrl } },
    }]
    : bodyTexts;
  const container: APIContainerComponent = {
    type: ComponentType.Container,
    components: [
      ...body,
      { type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small },
      textDisplay("-# AI Model Tracker"),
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
