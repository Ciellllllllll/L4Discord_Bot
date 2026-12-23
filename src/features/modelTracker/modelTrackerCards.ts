import { ComponentCardBuilder } from "../../core/componentCard.js";
import type { TrackedModel } from "./modelTrackerTypes.js";
import { vendorLabel } from "./modelTrackerVendors.js";

// 1枚のカードに並べるモデルの上限。超えた分は件数だけ示す。
const MAX_LISTED_MODELS = 20;
const MAX_MODEL_NAME_LENGTH = 80;
// モデル一覧の文字数の上限。Discord はメッセージ内の文字の合計を4000字までに制限するため、
// 情報源の欄・フッター・「ほか N 件」の分を残す。超えると送信自体が失敗する。
const MAX_MODEL_LIST_LENGTH = 3500;

// 1回の確認で見つかった、同じ情報源・同じ会社の新しいモデル。通知はこの単位で1枚のカードにする。
export type NewModelGroup = {
  vendor: string;
  sourceLabel: string;
  models: TrackedModel[];
};

/** 新しいモデルを会社ごとにまとめる。見つかった順を保つ。 */
export function groupNewModels(
  sourceLabel: string,
  models: readonly TrackedModel[],
): NewModelGroup[] {
  const groups = new Map<string, NewModelGroup>();
  for (const model of models) {
    const group = groups.get(model.vendor);
    if (group) {
      group.models.push(model);
      continue;
    }
    groups.set(model.vendor, { vendor: model.vendor, sourceLabel, models: [model] });
  }
  return [...groups.values()];
}

function formatModelLine(model: TrackedModel): string {
  const id = `\`${model.modelId}\``;
  const head = model.url ? `[${id}](${model.url})` : id;
  if (!model.name) {
    return `- ${head}`;
  }
  return `- ${head} — ${model.name.slice(0, MAX_MODEL_NAME_LENGTH)}`;
}

/** 新しいモデルの通知カード。discoveredAt は Bot が見つけた時刻（公式の発表日ではない）。 */
export function buildNewModelsCard(group: NewModelGroup, discoveredAt: Date): ComponentCardBuilder {
  // モデルの一覧を、件数と文字数の上限まで並べる
  const lines: string[] = [];
  let listLength = 0;
  for (const model of group.models.slice(0, MAX_LISTED_MODELS)) {
    const line = formatModelLine(model);
    if (listLength + line.length + 1 > MAX_MODEL_LIST_LENGTH) {
      break;
    }
    lines.push(line);
    listLength += line.length + 1;
  }
  const hiddenCount = group.models.length - lines.length;
  if (hiddenCount > 0) {
    lines.push(`ほか ${hiddenCount} 件`);
  }

  return new ComponentCardBuilder()
    .setAuthor({ name: "AI Model Tracker" })
    .setTitle(`${vendorLabel(group.vendor)} の新しいモデル`)
    .setDescription(lines.join("\n"))
    .addFields({ name: "情報源", value: group.sourceLabel })
    .setFooter({ text: "検出" })
    .setTimestamp(discoveredAt);
}
