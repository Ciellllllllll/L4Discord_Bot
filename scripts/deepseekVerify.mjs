import path from "node:path";

// DeepSeek レビューの誤検出を減らすための処理。差分だけでは、変更していない行や別ファイルの定義が
// 見えず「未定義」「必ず失敗する」と誤認するため、指摘ごとに実際のファイルを渡して確認する。

export function numberLines(content) {
  return content.split("\n").map((line, index) => `${index + 1}: ${line}`).join("\n");
}

// 相対 import の参照先を返す。TypeScript では "./a.js" と書いて a.ts を指すため、.ts も候補にする。
export function findLocalImports(filename, content, knownPaths) {
  const found = new Set();
  for (const [, specifier] of content.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
    const base = path.posix.join(path.posix.dirname(filename), specifier);
    const candidates = [base, base.replace(/\.js$/, ".ts"), `${base}.ts`, `${base}/index.ts`];
    const match = candidates.find((candidate) => knownPaths.has(candidate));
    if (match) found.add(match);
  }
  return [...found];
}

/**
 * 指摘対象のファイルを必ず全文で含め、import 先、import 元の順に上限まで加える。
 * contents は「パス → 全文」の Map。
 */
export function selectRelatedFiles(filename, contents, maxChars) {
  const content = contents.get(filename);
  if (content === undefined) return { included: [], omitted: [filename] };

  const imports = findLocalImports(filename, content, contents);
  const importers = [...contents.keys()].filter(
    (other) => findLocalImports(other, contents.get(other), contents).includes(filename),
  );
  const included = [filename];
  const omitted = [];
  let length = numberLines(content).length;

  for (const related of new Set([...imports, ...importers])) {
    if (related === filename) continue;
    const relatedLength = numberLines(contents.get(related)).length;
    if (length + relatedLength > maxChars) {
      omitted.push(related);
      continue;
    }
    included.push(related);
    length += relatedLength;
  }
  return { included, omitted };
}

export function formatFiles(filenames, contents) {
  return filenames
    .map((filename) => `FILE: ${filename}\n${numberLines(contents.get(filename))}`)
    .join("\n\n---\n\n");
}

function normalizeCode(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

/**
 * 検証結果を指摘に当てはめる。採用するのは、confirmed と判定され、根拠の引用が実際のコードにある指摘だけ。
 * 答えがない指摘は unverified として分ける。
 */
export function applyVerdicts(comments, verdicts, sourceText) {
  const source = normalizeCode(sourceText);
  const result = { confirmed: [], rejected: [], unverified: [] };

  comments.forEach((comment, index) => {
    const answers = Array.isArray(verdicts) ? verdicts.filter((verdict) => String(verdict?.index) === String(index)) : [];
    const answer = answers.length === 1 ? answers[0] : undefined;
    if (!answer || !["confirmed", "refuted", "uncertain"].includes(answer.verdict)) {
      result.unverified.push(comment);
      return;
    }
    const quotes = Array.isArray(answer.evidence) ? answer.evidence.map((quote) => normalizeCode(String(quote ?? "").replace(/^\s*\d+: /gm, ""))) : [];
    const grounded = quotes.some((quote) => quote.length >= 5) && quotes.every((quote) => quote && source.includes(quote));
    if (answer.verdict === "confirmed" && grounded) {
      result.confirmed.push(comment);
    } else {
      result.rejected.push({ ...comment, reason: String(answer.reason ?? "") });
    }
  });
  return result;
}

// 最初の総評には除外した指摘の話が残りうるため、除外があったときは検証後の結果だけから作り直す。
export function buildVerifiedReview(review, { confirmed, rejected, unverified }) {
  const has = (...severities) => confirmed.some((comment) => severities.includes(comment.severity));
  const risk_level = has("blocker", "major") ? "high" : has("minor") ? "medium" : "low";
  if (rejected.length === 0 && unverified.length === 0) return { ...review, risk_level };

  const summary = [
    `実際のコードと照合し、${confirmed.length}件の指摘を採用しました。`,
    rejected.length > 0 ? `裏付けが取れない${rejected.length}件は除外しました。` : "",
    unverified.length > 0 ? `${unverified.length}件は検証を完了できなかったため掲載していません。実行ログを確認してください。` : "",
  ].join("");
  return { ...review, summary, risk_level };
}
