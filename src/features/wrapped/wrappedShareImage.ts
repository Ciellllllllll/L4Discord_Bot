import { createHash } from "node:crypto";
import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  MONTH_THEMES,
  loadCanvasModule,
  toDrawableText,
} from "./wrappedShareCanvas.js";
import { WRAPPED_SHARE_DESIGNS, type WrappedShareDesign } from "./wrappedShareDesigns.js";
import type { WrappedSummary } from "./wrappedTypes.js";

export type WrappedShareImageOptions = {
  // 画像に載せる相手の表示名。分からないときは null にして、欄ごと省く。
  partnerName: string | null;
  // アイコン画像のデータ。取得できなかったときは null にして、名前の1文字目を描く。
  avatar: Buffer | null;
};

// 人ごとに違うデザインを割り当てる。ID と年から決めるので、保存しなくても同じ年は毎回同じになる。
export function pickWrappedShareDesign(userId: string, year: number): WrappedShareDesign {
  const designs = Object.keys(WRAPPED_SHARE_DESIGNS) as WrappedShareDesign[];
  const hash = createHash("sha256").update(`${userId}:${year}`).digest().readUInt32BE(0);
  return designs[hash % designs.length]!;
}

// チャンネルへシェアする年間まとめ画像（PNG）を作る。
export async function renderWrappedShareImage(
  summary: WrappedSummary,
  options: WrappedShareImageOptions,
): Promise<Buffer> {
  const canvasModule = await loadCanvasModule();
  const canvas = canvasModule.createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  const context = canvas.getContext("2d");
  context.lang = "ja";

  // アイコンが壊れていても画像全体は作れるため、読めないときは頭文字に切り替える
  const avatarImage = options.avatar
    ? await canvasModule.loadImage(options.avatar).catch(() => null)
    : null;
  const maxMessages = Math.max(...summary.monthlyMessages);
  const busiestMonth = maxMessages > 0 ? summary.monthlyMessages.indexOf(maxMessages) : null;

  WRAPPED_SHARE_DESIGNS[pickWrappedShareDesign(summary.userId, summary.year)](context, {
    summary,
    name: toDrawableText(summary.displayName) || "メンバー",
    partnerName: options.partnerName,
    avatarImage,
    theme: MONTH_THEMES[busiestMonth ?? 0]!,
    busiestMonth,
  });
  return canvas.encode("png");
}
