// DeepSeek が返した指摘の形式を確かめ、対象の行が実在するものだけを残す。

const severities = new Set(["blocker", "major", "minor", "nit"]);

function normalizeSeverity(severity) {
  const value = String(severity ?? "").trim().toLowerCase();
  return severities.has(value) ? value : "minor";
}

/** 差分に現れる、変更後ファイルの行番号を集める。 */
export function collectDiffLines(patch) {
  const lines = new Set();
  let newLine = null;

  for (const line of patch.split("\n")) {
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = Number(hunk[1]);
    } else if (newLine !== null && (line.startsWith("+") || line.startsWith(" "))) {
      lines.add(newLine);
      newLine += 1;
    }
  }
  return lines;
}

/**
 * hasLine(path, line) が真になる指摘だけを、最大 limit 件返す。
 * dropped は形式や位置が不正、または件数の上限で除いた数。同じ指摘の重複は1件と数える。
 */
export function filterFindings(rawComments, hasLine, limit) {
  const comments = [];
  const seen = new Set();
  const droppedKeys = new Set();

  for (const raw of rawComments) {
    const path = String(raw?.path ?? "").trim();
    const line = Number(raw?.line);
    const body = String(raw?.body ?? "").trim();
    const title = String(raw?.title ?? "").trim() || "DeepSeekレビュー";
    const key = JSON.stringify([path, line, title]);

    if (seen.has(key)) continue;
    if (!path || !body || !Number.isInteger(line) || line <= 0 || !hasLine(path, line) || comments.length >= limit) {
      droppedKeys.add(key);
      continue;
    }
    seen.add(key);
    comments.push({
      path,
      line,
      severity: normalizeSeverity(raw.severity),
      title: title.slice(0, 120).toWellFormed(),
      body: body.slice(0, 3000).toWellFormed(),
    });
  }
  return { comments, dropped: droppedKeys.size };
}
