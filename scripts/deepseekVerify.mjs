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

const fileSeparator = "\n\n---\n\n";

export function formatFiles(filenames, contents) {
  return filenames
    .map((filename) => `FILE: ${filename}\n${numberLines(contents.get(filename))}`)
    .join(fileSeparator);
}

/** 上限に収まるファイルだけを1つの文章にまとめ、入らなかったファイルと分けて返す。 */
export function packFiles(filenames, contents, maxChars) {
  const included = [];
  const omitted = [];
  let length = 0;
  for (const filename of filenames) {
    const size = contents.has(filename) ? formatFiles([filename], contents).length + (included.length > 0 ? fileSeparator.length : 0) : Infinity;
    if (length + size > maxChars) {
      omitted.push(filename);
      continue;
    }
    included.push(filename);
    length += size;
  }
  return { text: formatFiles(included, contents), included, omitted };
}

function normalizeCode(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

// 行番号や差分記号を付けたまま引用されることがあるため、それらを除いた形でも照合する
function quoteVariants(quote) {
  const text = String(quote ?? "");
  const withoutNumbers = text.replace(/^\s*\d+: /gm, "");
  return [text, withoutNumbers, withoutNumbers.replace(/^[ +-]/gm, "")].map(normalizeCode);
}

/**
 * 検証結果を指摘に当てはめる。採用するのは、confirmed と判定され、根拠の引用が実際のコードにある指摘だけ。
 * 答えがない指摘と uncertain の指摘は unverified として分ける。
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
    // コードが足りず判断できない指摘は、誤りと決まったわけではないので「裏付けなし」に含めない
    if (answer.verdict === "uncertain") {
      result.unverified.push({ ...comment, reason: String(answer.reason ?? "") });
      return;
    }
    // 引用は配列でなく文字列1つで返ることがある
    const evidence = [answer.evidence ?? []].flat();
    const quotes = evidence.map((quote) => quoteVariants(quote).find((variant) => variant && source.includes(variant)));
    const grounded = quotes.some((quote) => quote?.length >= 5) && quotes.every(Boolean);
    if (answer.verdict === "confirmed" && grounded) {
      result.confirmed.push(comment);
    } else {
      result.rejected.push({ ...comment, reason: String(answer.reason ?? "") });
    }
  });
  return result;
}

/**
 * 検証後の結果に合わせて総評とリスクを決める。最初の総評には除外した指摘の話が残りうるため、
 * 除外や確認漏れがあったときは作り直す。
 * dropped は形式や位置が不正で検証前に除いた数、notes は確認できなかった範囲の説明。
 * remarks は伝えておく補足で、リスクや総評の扱いには影響しない。
 */
export function buildVerifiedReview(review, { confirmed, rejected, unverified }, { dropped = 0, notes = [], remarks = [] } = {}) {
  const has = (...severities) => confirmed.some((comment) => severities.includes(comment.severity));
  const incomplete = unverified.length > 0 || dropped > 0 || notes.length > 0;
  // 確認しきれていないときに「低」や「中」と示すと安全だと誤解されるため、不明にする
  const risk_level = has("blocker", "major") ? "high" : incomplete ? "unknown" : has("minor") ? "medium" : "low";
  const original = typeof review.summary === "string" ? review.summary.trim() : "";
  if (original && rejected.length === 0 && !incomplete) {
    // 指摘がないときは、総評の書き方によらず指摘なしと分かるようにする
    const text = confirmed.length > 0 ? original : `採用した指摘はありません。\n変更内容: ${original}`;
    return { summary: [text, ...remarks].join("\n"), risk_level };
  }

  const summary = [
    confirmed.length > 0 ? `実際のコードと照合し、${confirmed.length}件の指摘を採用しました。` : "採用した指摘はありません。",
    rejected.length > 0 ? `裏付けが取れない${rejected.length}件は除外しました。` : "",
    dropped > 0 ? `対象の行を特定できない、または件数の上限を超えた${dropped}件は除外しました。` : "",
    unverified.length > 0 ? `${unverified.length}件は確かめきれなかったため掲載していません。実行ログを確認してください。` : "",
    ...notes,
    ...remarks,
  ].join("");
  return { summary, risk_level };
}
