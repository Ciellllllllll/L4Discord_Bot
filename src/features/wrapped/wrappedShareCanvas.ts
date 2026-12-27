import { fileURLToPath } from "node:url";
import type { Image, SKRSContext2D } from "@napi-rs/canvas";
import { MIN_MESSAGES_FOR_PEAK } from "./wrappedPageFields.js";
import { formatDurationJa } from "./wrappedStatsMath.js";
import type { WrappedSummary } from "./wrappedTypes.js";

type CanvasModule = typeof import("@napi-rs/canvas");

export const CANVAS_WIDTH = 1600;
export const CANVAS_HEIGHT = 900;
export const INK_COLOR = "#14120f";
export const PAPER_COLOR = "#ffffff";

const FONT_FAMILY = "WrappedSans";
// src/ と dist/ のどちらから実行しても、リポジトリ直下の assets/ を指す。
const FONT_PATH = fileURLToPath(
  new URL("../../../assets/fonts/NotoSansJP-Bold.otf", import.meta.url),
);

// 1月から12月までの配色。一番話した月の色をカードに使う。
// field は黒文字用の明るい背景、vivid は白と黒の両方が読める背景、deep は白文字用の背景、accent は強調の1点に使う。
export const MONTH_THEMES = [
  { field: "#9cc9ff", vivid: "#4a9bff", deep: "#1550c8", accent: "#d7263d" },
  { field: "#c3b1ff", vivid: "#a67cff", deep: "#5b2be0", accent: "#c92a12" },
  { field: "#ffa8c9", vivid: "#ff5fa2", deep: "#c01f6a", accent: "#1f4bff" },
  { field: "#ff9a8a", vivid: "#ff6b6b", deep: "#b82f4a", accent: "#1b3be0" },
  { field: "#8fe08a", vivid: "#3fae55", deep: "#17733a", accent: "#5b1fd6" },
  { field: "#5fd9be", vivid: "#0fae96", deep: "#07705f", accent: "#c41a55" },
  { field: "#4cc3ff", vivid: "#1fa4e0", deep: "#1f3bff", accent: "#c0162f" },
  { field: "#ffcf33", vivid: "#e39300", deep: "#8a5200", accent: "#e0301e" },
  { field: "#ffb13d", vivid: "#f07818", deep: "#a84308", accent: "#2440e0" },
  { field: "#ff8a4c", vivid: "#ff5a36", deep: "#b0340f", accent: "#2036c8" },
  { field: "#ff7a6b", vivid: "#e8555a", deep: "#9c2333", accent: "#1f2fc0" },
  { field: "#d6dce8", vivid: "#8a94a8", deep: "#3a4660", accent: "#e0301e" },
] as const;

// 5つのデザインが共通で受け取る、描画に必要な材料。
export type ShareCard = {
  summary: WrappedSummary;
  // 同梱フォントで描ける形に直した名前
  name: string;
  partnerName: string | null;
  avatarImage: Image | null;
  theme: (typeof MONTH_THEMES)[number];
  // 一番話した月（0〜11）。発言が無い年は null
  busiestMonth: number | null;
};

let canvasModulePromise: Promise<CanvasModule> | null = null;

// 画像ライブラリは大きいため、最初のシェアまで読み込まない。
// 読み込みに失敗しても、Bot の起動は止まらず、シェアだけが文字カードに切り替わる。
export function loadCanvasModule(): Promise<CanvasModule> {
  canvasModulePromise ??= import("@napi-rs/canvas").then((canvasModule) => {
    if (!canvasModule.GlobalFonts.registerFromPath(FONT_PATH, FONT_FAMILY)) {
      throw new Error(`wrapped share font could not be loaded: ${FONT_PATH}`);
    }
    return canvasModule;
  });
  return canvasModulePromise;
}

// 名前に含まれる装飾文字を普通の文字へ直し、同梱フォントに無い絵文字と、目に見えない文字を取り除く。
export function toDrawableText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\p{C}\p{Default_Ignorable_Code_Point}\u2800]|\u20E3/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

// 称号を単語の切れ目で2行に分ける。長い方の行が一番短くなる位置を選び、「の」「する」で始まる行は作らない。
export function splitTitle(title: string): string[] {
  if ([...title].length <= 4) {
    return [title];
  }
  const words = [...new Intl.Segmenter("ja", { granularity: "word" }).segment(title)];
  let bestLines = [title];
  let bestLength = [...title].length;
  for (const { index } of words.slice(1)) {
    const lines = [title.slice(0, index), title.slice(index)];
    const length = Math.max(...lines.map((line) => [...line].length));
    if (length < bestLength && !/^(?:の|する)/.test(lines[1]!)) {
      bestLines = lines;
      bestLength = length;
    }
  }
  return bestLines;
}

function setFont(context: SKRSContext2D, size: number): void {
  context.font = `${size}px ${FONT_FAMILY}`;
}

type TextSize = { max: number; min: number; width: number };

// 幅に収まる最大の文字サイズを探す。最小サイズより小さくはしない。
function findFittingSize(context: SKRSContext2D, text: string, size: TextSize): number {
  let fontSize = size.max;
  setFont(context, fontSize);
  while (fontSize > size.min && context.measureText(text).width > size.width) {
    fontSize -= 1;
    setFont(context, fontSize);
  }
  return fontSize;
}

type TextStyle = { x: number; y: number; size: number; color: string; align?: "left" | "center" | "right" };

export function drawText(context: SKRSContext2D, text: string, style: TextStyle): void {
  setFont(context, style.size);
  context.fillStyle = style.color;
  context.textAlign = style.align ?? "left";
  context.textBaseline = "alphabetic";
  context.fillText(text, style.x, style.y);
}

type FittedTextStyle = { x: number; y: number; color: string } & TextSize;

// 幅に収まるまで文字を小さくし、最小サイズでも収まらない分は「…」で省略して描く。描いた幅を返す。
export function drawFittedText(context: SKRSContext2D, text: string, style: FittedTextStyle): number {
  const size = findFittingSize(context, text, style);

  let characters = [...text];
  let visibleText = text;
  while (characters.length > 0 && context.measureText(visibleText).width > style.width) {
    characters = characters.slice(0, -1);
    visibleText = `${characters.join("")}…`;
  }
  drawText(context, visibleText, { x: style.x, y: style.y, size, color: style.color });
  return context.measureText(visibleText).width;
}

// 文字の余白を除いた形を、指定した四角いっぱいに引き伸ばして描く。
export function drawStretchedText(
  context: SKRSContext2D,
  text: string,
  box: { x: number; y: number; width: number; height: number },
): void {
  setFont(context, 200);
  context.textAlign = "left";
  context.textBaseline = "alphabetic";
  const bounds = context.measureText(text);
  const textWidth = bounds.actualBoundingBoxLeft + bounds.actualBoundingBoxRight;
  const textHeight = bounds.actualBoundingBoxAscent + bounds.actualBoundingBoxDescent;

  context.save();
  context.translate(box.x, box.y);
  context.scale(box.width / textWidth, box.height / textHeight);
  context.fillText(text, bounds.actualBoundingBoxLeft, bounds.actualBoundingBoxAscent);
  context.restore();
}

// アイコンを丸く描く。画像が無いときは、丸の中に名前の1文字目を描く。
export function drawAvatar(
  context: SKRSContext2D,
  card: ShareCard,
  circle: { x: number; y: number; radius: number },
  colors: { fill: string; text: string } = { fill: INK_COLOR, text: PAPER_COLOR },
): void {
  const { x, y, radius } = circle;
  context.save();
  context.beginPath();
  context.arc(x, y, radius, 0, Math.PI * 2);
  context.clip();
  if (card.avatarImage) {
    context.drawImage(card.avatarImage, x - radius, y - radius, radius * 2, radius * 2);
  } else {
    context.fillStyle = colors.fill;
    context.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    context.fillStyle = colors.text;
    context.textAlign = "center";
    context.textBaseline = "middle";
    setFont(context, radius);
    context.fillText([...card.name][0]!, x, y);
  }
  context.restore();
}

// 「◯◯ さんの2027年は」を描く。長い名前は全体を小さくし、それでも収まらない分だけ名前を省略する。
export function drawNameLine(
  context: SKRSContext2D,
  card: ShareCard,
  style: { x: number; y: number; size: number; width: number; color: string },
): void {
  const { x, y, color } = style;
  const suffix = ` さんの${card.summary.year}年は`;
  const size = findFittingSize(context, card.name + suffix, { max: style.size, min: 20, width: style.width });
  const width = style.width - context.measureText(suffix).width;
  const nameWidth = drawFittedText(context, card.name, { x, y, color, max: size, min: size, width });
  drawText(context, suffix, { x: x + nameWidth, y, size, color });
}

// 「1時間5分」のような長さを、一番大きい単位だけの「1時間」にする。
function formatRoughDuration(seconds: number): string {
  return formatDurationJa(seconds).replace(/^([\d,]+(?:時間|分|秒)).*$/, "$1");
}

// 主な数字を2列に並べる。記録が無い項目は載せず、前へ詰める。
export function drawFacts(
  context: SKRSContext2D,
  card: ShareCard,
  style: { x: number; y: number; columnWidth: number; rowHeight: number; size: number; color: string },
): void {
  const { summary } = card;
  const facts: string[] = [];
  if (summary.totalMessages > 0) {
    facts.push(`${summary.totalMessages.toLocaleString("ja-JP")}件`);
  }
  if (summary.totalVoiceSeconds > 0) {
    facts.push(`${formatRoughDuration(summary.totalVoiceSeconds)} VC`);
  }
  if (summary.activeDays > 0) {
    facts.push(`${summary.activeDays}日 話した`);
  }
  // 発言が少なく偶然で決まる間は、活動ピークを載せない
  if (summary.totalMessages >= MIN_MESSAGES_FOR_PEAK && summary.peakHourJst !== null) {
    facts.push(`${summary.peakHourJst}時台がピーク`);
  }

  // 数字を主役にするため、単位は小さく添える。全部の項目が列に収まる大きさにそろえる
  const parts = facts.map((fact) => /^([\d,]+)(.*)$/.exec(fact)!);
  const unitScale = 0.38;
  let size = style.size;
  const measure = (amount: string, unit: string) => {
    setFont(context, size);
    const amountWidth = context.measureText(amount).width;
    setFont(context, size * unitScale);
    return amountWidth + size * 0.1 + context.measureText(unit).width;
  };
  while (parts.some(([, amount, unit]) => measure(amount!, unit!) > style.columnWidth - 16)) {
    size -= 1;
  }
  for (const [index, [, amount, unit]] of parts.entries()) {
    const x = style.x + (index % 2) * style.columnWidth;
    const y = style.y + Math.floor(index / 2) * style.rowHeight;
    drawText(context, amount!, { x, y, size, color: style.color });
    const amountWidth = context.measureText(amount!).width;
    drawText(context, unit!, { x: x + amountWidth + size * 0.1, y, size: size * unitScale, color: style.color });
  }
}

// 推しゲームと一番絡んだ相手を、渡された場所へ順に描く。記録が無い項目は詰める。
export function drawFavorites(
  context: SKRSContext2D,
  card: ShareCard,
  style: { cells: ReadonlyArray<{ x: number; y: number }>; width: number; color: string },
): void {
  const topGame = card.summary.topGames[0];
  const favorites = [
    { label: "推しゲーム", value: topGame ? toDrawableText(topGame.label) : "" },
    { label: "一番絡んだ相手", value: card.partnerName ? toDrawableText(card.partnerName) : "" },
  ].filter((favorite) => favorite.value !== "");

  for (const [index, { label, value }] of favorites.entries()) {
    const { x, y } = style.cells[index]!;
    drawText(context, label, { x, y, size: 18, color: style.color });
    const valueX = context.measureText(label).width + 14;
    drawFittedText(context, value, {
      x: x + valueX,
      y,
      color: style.color,
      max: 26,
      min: 16,
      width: style.width - valueX,
    });
  }
}
