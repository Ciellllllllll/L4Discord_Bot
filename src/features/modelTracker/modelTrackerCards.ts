import { ComponentCardBuilder } from "../../core/componentCard.js";
import type { TrackedModel } from "./modelTrackerTypes.js";
import { vendorLabel } from "./modelTrackerVendors.js";

// 1枚のカードに並べるモデルの上限。超えた分は件数だけ示し、カードの文字数上限（4000字）を超えないようにする。
const MAX_LISTED_MODELS = 20;
const MAX_MODEL_NAME_LENGTH = 80;

// 1回の確認で見つかった、同じ情報源・同じ会社の新しいモデル。通知はこの単位で1枚のカードにする。
export type NewModelGroup = {
  vendor: string;
  sourceLabel: string;
  models: TrackedModel[];
};

/** 新しいモデルを会社ごとにまとめる。見つかった順を保つ。 */
export function groupNewModels(sourceLabel: string, models: readonly TrackedModel[]): NewModelGroup[] {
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
  // モデルの一覧を、上限までの行にする
  const lines = group.models.slice(0, MAX_LISTED_MODELS).map(formatModelLine);
  const hiddenCount = group.models.length - MAX_LISTED_MODELS;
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
