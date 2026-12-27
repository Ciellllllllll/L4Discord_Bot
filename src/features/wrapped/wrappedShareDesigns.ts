import type { SKRSContext2D } from "@napi-rs/canvas";
import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  INK_COLOR,
  PAPER_COLOR,
  drawAvatar,
  drawFacts,
  drawFavorites,
  drawFittedText,
  drawNameLine,
  drawStretchedText,
  drawText,
  splitTitle,
  type ShareCard,
} from "./wrappedShareCanvas.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

type DrawDesign = (context: SKRSContext2D, card: ShareCard) => void;
type DayRecord = { month: number; dayOfMonth: number; messages: number };

function fillBackground(context: SKRSContext2D, color: string): void {
  context.fillStyle = color;
  context.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
}

// 1月1日から12月31日まで、発言が無い日も含めて並べる。
function listDays(card: ShareCard): DayRecord[] {
  const { year, dailyMessages } = card.summary;
  const days: DayRecord[] = [];
  for (let time = Date.UTC(year, 0, 1); time < Date.UTC(year + 1, 0, 1); time += MS_PER_DAY) {
    const date = new Date(time);
    days.push({
      month: date.getUTCMonth(),
      dayOfMonth: date.getUTCDate(),
      messages: dailyMessages.get(date.toISOString().slice(0, 10)) ?? 0,
    });
  }
  return days;
}

// 各月の発言量を、一番多い月を1とした割合にする。
function toMonthRatios(card: ShareCard): number[] {
  const { monthlyMessages } = card.summary;
  const maxMessages = Math.max(1, ...monthlyMessages);
  return monthlyMessages.map((messages) => messages / maxMessages);
}

// 右側に、名前・2行の称号・理由・主な数字・推しを縦に並べる。斜めの棒と柱の街で使う。
function drawSideProfile(context: SKRSContext2D, card: ShareCard): void {
  const x = 960;
  const width = 576;
  const color = INK_COLOR;
  drawNameLine(context, card, { x, y: 92, size: 32, width, color });

  // 2行の大きさをそろえるため、長い方の行に合わせた大きさを両方に使う
  const lines = splitTitle(card.summary.archetypeTitle);
  const longestLine = Math.max(...lines.map((line) => [...line].length));
  const size = Math.min(136, Math.floor(width / longestLine));
  for (const [index, line] of lines.entries()) {
    const y = 116 + size + index * size * 1.1;
    drawFittedText(context, line, { x: x - size * 0.04, y, color, max: size, min: 40, width });
  }
  const reasonY = 116 + size + (lines.length - 1) * size * 1.1 + 64;
  drawFittedText(context, card.summary.archetypeReason, { x, y: reasonY, color, max: 24, min: 16, width });

  drawFacts(context, card, { x, y: 650, columnWidth: 290, rowHeight: 96, size: 64, color });
  drawFavorites(context, card, { cells: [{ x, y: 812 }, { x, y: 852 }], width, color });
}

// 伸び縮みする年：西暦4桁の数字を3か月ずつに見立て、よく話した時期の数字ほど横に広げる。
function drawStretchedYear(context: SKRSContext2D, card: ShareCard): void {
  const { summary, theme } = card;
  fillBackground(context, "#e9ebf0");

  const quarters = [0, 3, 6, 9].map((start) =>
    summary.monthlyMessages.slice(start, start + 3).reduce((sum, messages) => sum + messages, 0),
  );
  const maxMessages = Math.max(...quarters);
  // 差を見えやすくするため2乗し、話していない時期の数字も読める幅を残す
  const weights = quarters.map((messages) => Math.max(0.14, (messages / Math.max(1, maxMessages)) ** 2));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const gap = 20;
  const digitsWidth = CANVAS_WIDTH - 48 - gap * 3;
  const busiestQuarter = maxMessages > 0 ? quarters.indexOf(maxMessages) : -1;

  let x = 24;
  for (const [index, digit] of [...String(summary.year)].entries()) {
    const width = (weights[index]! / totalWeight) * digitsWidth;
    context.fillStyle = index === busiestQuarter ? theme.accent : INK_COLOR;
    drawStretchedText(context, digit, { x, y: 24, width, height: 570 });
    const label = `${index * 3 + 1}–${index * 3 + 3}月`;
    drawText(context, label, { x, y: 632, size: 20, color: INK_COLOR });
    x += width + gap;
  }

  const color = INK_COLOR;
  drawAvatar(context, card, { x: 74, y: 756, radius: 50 });
  drawNameLine(context, card, { x: 150, y: 718, size: 28, width: 740, color });
  drawFittedText(context, summary.archetypeTitle, { x: 146, y: 808, color, max: 84, min: 40, width: 740 });
  drawFavorites(context, card, { cells: [{ x: 150, y: 860 }, { x: 530, y: 860 }], width: 360, color });
  drawFacts(context, card, { x: 960, y: 768, columnWidth: 310, rowHeight: 86, size: 62, color });
}

// 月の満ち欠け：12か月を12個の月で表し、よく話した月ほど満ちる。一番話した月は満月としてアイコンを入れる。
function drawMoonPhases(context: SKRSContext2D, card: ShareCard): void {
  const { theme, summary } = card;
  const radius = 118;
  fillBackground(context, theme.deep);

  // 発言が無い年も、アイコンの置き場所として1月を使う
  const avatarMonth = card.busiestMonth ?? 0;
  for (const [month, ratio] of toMonthRatios(card).entries()) {
    const x = 60 + radius + (month % 6) * 249;
    const y = 40 + radius + Math.floor(month / 6) * 262;
    context.fillStyle = "rgba(0, 0, 0, 0.3)";
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fill();

    if (month === avatarMonth) {
      drawAvatar(context, card, { x, y, radius }, { fill: PAPER_COLOR, text: theme.deep });
    } else {
      // 右半分の円と、欠け具合を表すだ円をつないで、光っている部分を描く
      context.fillStyle = PAPER_COLOR;
      context.beginPath();
      context.arc(x, y, radius, -Math.PI / 2, Math.PI / 2);
      context.ellipse(x, y, Math.abs(2 * ratio - 1) * radius, radius, 0, Math.PI / 2, -Math.PI / 2, ratio < 0.5);
      context.fill();
    }
    drawText(context, String(month + 1), { x: x - radius, y: y - radius + 20, size: 20, color: PAPER_COLOR });
  }

  const color = PAPER_COLOR;
  drawNameLine(context, card, { x: 60, y: 624, size: 30, width: 1000, color });
  drawFittedText(context, summary.archetypeTitle, { x: 54, y: 768, color, max: 140, min: 60, width: 1010 });
  drawFavorites(context, card, { cells: [{ x: 60, y: 844 }, { x: 570, y: 844 }], width: 480, color });
  drawFacts(context, card, { x: 1110, y: 716, columnWidth: 232, rowHeight: 92, size: 54, color });
}

// 斜めの12本：左端から突き出す棒の長さで、月ごとの発言量を表す。
function drawDiagonalBars(context: SKRSContext2D, card: ShareCard): void {
  const { theme } = card;
  const thickness = 42;
  const minLength = 56;
  const maxLength = 740;
  fillBackground(context, theme.field);

  for (const [month, ratio] of toMonthRatios(card).entries()) {
    const length = minLength + ratio * (maxLength - minLength);
    const isBusiest = month === card.busiestMonth;
    context.save();
    context.translate(0, 300 + month * 53);
    context.rotate(-0.38);
    // 発言が無い月は、棒を描かずに月の数字だけを残す
    if (ratio > 0) {
      context.fillStyle = isBusiest ? theme.accent : INK_COLOR;
      context.fillRect(-60, -thickness / 2, length + 60, thickness);
    }
    drawText(context, String(month + 1), {
      x: length - 12,
      y: 10,
      size: 28,
      color: isBusiest ? PAPER_COLOR : ratio > 0 ? theme.field : INK_COLOR,
      align: "right",
    });
    context.restore();
  }

  drawAvatar(context, card, { x: 128, y: 124, radius: 72 });
  drawSideProfile(context, card);
}

// 巨大な発言数：年間の発言数を画面いっぱいに置き、数字の内側を毎日の発言量の棒で塗る。
function drawGiantCount(context: SKRSContext2D, card: ShareCard): void {
  const { summary, theme } = card;
  const digits = String(summary.totalMessages);
  const days = listDays(card);
  const maxMessages = Math.max(1, ...days.map((day) => day.messages));

  // 桁が少ないときに1文字が広がりすぎないよう、1桁の幅に上限を設ける
  context.fillStyle = PAPER_COLOR;
  const width = Math.min(CANVAS_WIDTH + 48, digits.length * 460);
  drawStretchedText(context, digits, { x: -24, y: 264, width, height: 660 });

  // 棒は数字と重なる部分だけに描き、最後に背景を数字の後ろへ敷く
  context.globalCompositeOperation = "source-atop";
  context.fillStyle = INK_COLOR;
  const dayWidth = Math.min(CANVAS_WIDTH, width - 24) / days.length;
  for (const [index, day] of days.entries()) {
    // 1日だけ飛び抜けて多くても他の日が潰れないよう、平方根で高さの差を縮める
    const height = Math.sqrt(day.messages / maxMessages) * 600;
    context.fillRect(index * dayWidth, CANVAS_HEIGHT - height, dayWidth * 0.75, height);
  }
  context.globalCompositeOperation = "destination-over";
  fillBackground(context, theme.vivid);
  context.globalCompositeOperation = "source-over";

  const color = INK_COLOR;
  drawNameLine(context, card, { x: 60, y: 72, size: 28, width: 800, color });
  drawFittedText(context, summary.archetypeTitle, { x: 56, y: 172, color, max: 96, min: 48, width: 800 });
  drawFavorites(context, card, { cells: [{ x: 60, y: 226 }, { x: 480, y: 226 }], width: 390, color });
  drawFacts(context, card, { x: 910, y: 114, columnWidth: 225, rowHeight: 82, size: 50, color });
  drawAvatar(context, card, { x: 1464, y: 134, radius: 76 });
}

// 365本の柱：奥から手前へ12か月、左から右へ日付を並べ、柱の高さで毎日の発言量を表す。
function drawPillarCity(context: SKRSContext2D, card: ShareCard): void {
  const { theme } = card;
  const days = listDays(card);
  const maxMessages = Math.max(1, ...days.map((day) => day.messages));
  const busiestDay = days.find((day) => day.messages === maxMessages);
  fillBackground(context, theme.field);

  // 日付・月・高さを、斜め上から見た画面上の位置に変える
  const project = (day: number, month: number, height: number): [number, number] => [
    388 + day * 17.5 - month * 29,
    330 + day * 8.8 + month * 15 - height,
  ];
  const fillFace = (color: string, points: Array<[number, number]>) => {
    context.fillStyle = color;
    context.beginPath();
    for (const [x, y] of points) {
      context.lineTo(x, y);
    }
    context.closePath();
    context.fill();
  };

  // 手前の柱が奥の柱を隠すよう、奥から順に描く
  const depth = (day: DayRecord) => day.dayOfMonth + day.month;
  for (const day of [...days].sort((a, b) => depth(a) - depth(b) || a.month - b.month)) {
    const height = 3 + (day.messages / maxMessages) * 220;
    const left = day.dayOfMonth - 1;
    const right = left + 0.82;
    const back = day.month;
    const front = back + 0.72;
    const isBusiest = day === busiestDay;
    const frontFace = [project(left, front, 0), project(right, front, 0), project(right, front, height), project(left, front, height)];
    const sideFace = [project(right, back, 0), project(right, front, 0), project(right, front, height), project(right, back, height)];
    const topFace = [project(left, back, height), project(right, back, height), project(right, front, height), project(left, front, height)];

    // 横の面は、上から半透明の色を重ねて影にする
    fillFace(isBusiest ? theme.accent : INK_COLOR, frontFace);
    fillFace(isBusiest ? theme.accent : theme.field, sideFace);
    fillFace(isBusiest ? "rgba(0, 0, 0, 0.35)" : "rgba(20, 18, 15, 0.55)", sideFace);
    fillFace(isBusiest ? theme.accent : PAPER_COLOR, topFace);
    if (isBusiest) {
      fillFace("rgba(255, 255, 255, 0.35)", topFace);
    }
  }

  // 右下の辺に月の数字、左下に読み方を置く
  for (let month = 0; month < 12; month += 1) {
    const [x, y] = project(31.4, month + 0.6, 0);
    drawText(context, String(month + 1), { x, y: y + 8, size: 16, color: INK_COLOR });
  }
  drawText(context, "1本の柱が1日", { x: 64, y: 816, size: 20, color: INK_COLOR });
  if (busiestDay) {
    context.fillStyle = theme.accent;
    context.beginPath();
    context.roundRect(64, 837, 28, 11, 5.5);
    context.fill();
    const label = `最多の日 ${busiestDay.month + 1}/${busiestDay.dayOfMonth}`;
    drawText(context, label, { x: 102, y: 850, size: 20, color: INK_COLOR });
  }

  drawAvatar(context, card, { x: 128, y: 124, radius: 72 });
  drawSideProfile(context, card);
}

export const WRAPPED_SHARE_DESIGNS = {
  stretchedYear: drawStretchedYear,
  moonPhases: drawMoonPhases,
  diagonalBars: drawDiagonalBars,
  giantCount: drawGiantCount,
  pillarCity: drawPillarCity,
} satisfies Record<string, DrawDesign>;

export type WrappedShareDesign = keyof typeof WRAPPED_SHARE_DESIGNS;
