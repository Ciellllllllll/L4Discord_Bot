// ラチェット検査の AST 解析と4指標の集計ロジック。
//
// 正規表現ではなく devDependency の TypeScript compiler API（AST）で解析し、
// 文字列やコメントの中の似た記述を誤って数えないようにする。

import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { listSourceFiles } from "./check-boundaries.mjs";

export const DEFAULT_SRC_ROOT = resolve(import.meta.dirname, "..", "src");

// TypeScript はリポジトリの devDependency を使う。
// junction / symlink 経由で起動されても実体パスから node_modules を解決できるよう realpath を通す。
const ts = createRequire(realpathSync(fileURLToPath(import.meta.url)))("typescript");

export const FILE_COUNT_METRIC_KEYS = Object.freeze([
  "productionUnsafeCasts",
  "testUnsafeCasts",
  "silentCatches",
]);

export const METRIC_KEYS = Object.freeze([
  ...FILE_COUNT_METRIC_KEYS,
  "configKeys",
]);

// OS ごとのパス区切りを POSIX 形式にそろえる。
function toPosix(filePath) {
  return filePath.split(sep).join("/");
}

// 外部由来の vendor コードかを判定する。
function isVendorFile(relativePath) {
  return relativePath.startsWith("vendor/");
}

// テストファイル（*.spec.ts と src/test/）かを判定する。
function isTestFile(relativePath) {
  return relativePath.endsWith(".spec.ts") || relativePath.startsWith("test/");
}

// ノードの外側にある丸括弧を取り除く。
function unwrapParenthesized(node) {
  let current = node;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

// AST ノードの開始位置から 1 始まりの行番号を返す。
function getLineNumber(sourceFile, node) {
  const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return line + 1;
}

// 危険な型変換（unknown/any 経由の二重変換、または never への変換）かを判定し、
// 該当する場合は行番号の基準となる型ノードを返す。該当しなければ null。
function getUnsafeCastTypeNode(node) {
  if (!ts.isAsExpression(node) && !ts.isTypeAssertionExpression(node)) {
    return null;
  }
  // (b) never への変換（x as never / <never>x）。
  if (node.type.kind === ts.SyntaxKind.NeverKeyword) {
    return node.type;
  }
  // (a) unknown または any を経由する二重変換（as と山括弧の両方・混在を含む）。
  const inner = unwrapParenthesized(node.expression);
  if (!ts.isAsExpression(inner) && !ts.isTypeAssertionExpression(inner)) {
    return null;
  }
  if (
    inner.type.kind === ts.SyntaxKind.UnknownKeyword
    || inner.type.kind === ts.SyntaxKind.AnyKeyword
  ) {
    return inner.type;
  }
  return null;
}

// 戻り値として失敗を無言で捨てる定数式かを判定する。
// 対象: undefined / null / void <定数> / true / false / 数値・文字列リテラル / 空配列 / 空オブジェクト。
function isSilentConstantExpression(expression) {
  const inner = unwrapParenthesized(expression);
  if (
    inner.kind === ts.SyntaxKind.NullKeyword
    || inner.kind === ts.SyntaxKind.TrueKeyword
    || inner.kind === ts.SyntaxKind.FalseKeyword
    || (ts.isIdentifier(inner) && inner.text === "undefined")
    || ts.isNumericLiteral(inner)
    || ts.isStringLiteral(inner)
    || ts.isNoSubstitutionTemplateLiteral(inner)
  ) {
    return true;
  }
  // -1 / +0 のような単項符号付き数値リテラルも定数として扱う。
  if (
    ts.isPrefixUnaryExpression(inner)
    && (inner.operator === ts.SyntaxKind.MinusToken || inner.operator === ts.SyntaxKind.PlusToken)
    && ts.isNumericLiteral(unwrapParenthesized(inner.operand))
  ) {
    return true;
  }
  if (ts.isVoidExpression(inner)) {
    // void log(e) のような副作用付き呼び出しまで誤検出しないよう、定数の void に限定する。
    return isSilentConstantExpression(inner.expression);
  }
  if (ts.isArrayLiteralExpression(inner) && inner.elements.length === 0) {
    return true;
  }
  if (ts.isObjectLiteralExpression(inner) && inner.properties.length === 0) {
    return true;
  }
  return false;
}

// 関数本体または catch ブロックが「空、または定数だけを返す」かを判定する。
function isSilentBody(body) {
  if (!ts.isBlock(body)) {
    return isSilentConstantExpression(body);
  }

  const statements = body.statements.filter((statement) => !ts.isEmptyStatement(statement));
  if (statements.length === 0) {
    return true;
  }

  if (statements.length === 1 && ts.isReturnStatement(statements[0])) {
    const returnExpression = statements[0].expression;
    if (!returnExpression) {
      return true;
    }
    return isSilentConstantExpression(returnExpression);
  }

  return false;
}

// 現在のブロック（またはファイル直下）で宣言されたローカル関数が「無言ハンドラー」かを記録する。
// import された関数はファイル境界をまたぐ解決を避けるため対象外とする。
function extendSilentFunctionScope(parentScope, statements) {
  const scope = new Map(parentScope);

  for (const statement of statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
      scope.set(statement.name.text, isSilentBody(statement.body));
    }
  }

  for (const statement of statements) {
    if (!ts.isVariableStatement(statement)) {
      continue;
    }

    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name)) {
        continue;
      }

      const name = declaration.name.text;
      if (!declaration.initializer) {
        scope.set(name, false);
        continue;
      }

      const init = unwrapParenthesized(declaration.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        scope.set(name, isSilentBody(init.body));
      } else if (ts.isIdentifier(init) && scope.has(init.text)) {
        scope.set(name, scope.get(init.text));
      } else {
        scope.set(name, false);
      }
    }
  }

  return scope;
}

// .catch(fn) の第1引数や .then(ok, fn) の第2引数が無言ハンドラーかを判定する。
function isSilentHandlerExpression(expression, silentFunctionScope) {
  const inner = unwrapParenthesized(expression);

  if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) {
    return isSilentBody(inner.body);
  }

  // 同じファイル内の const / function 宣言だけ解決する（import された関数は対象外）。
  if (ts.isIdentifier(inner)) {
    return silentFunctionScope.get(inner.text) === true;
  }

  return false;
}

// 失敗を無言で捨てる .catch(...) または .then(..., ...) の呼び出しかを判定する。
function isSilentPromiseRejectionCall(node, silentFunctionScope) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) {
    return false;
  }

  const methodName = node.expression.name.text;
  if (methodName === "catch" && node.arguments.length >= 1) {
    return isSilentHandlerExpression(node.arguments[0], silentFunctionScope);
  }

  if (methodName === "then" && node.arguments.length >= 2) {
    return isSilentHandlerExpression(node.arguments[1], silentFunctionScope);
  }

  return false;
}

const CONFIG_ENTRY_PATH = "core/config.ts";
const CONFIG_SCHEMA_IMPORT_PATTERN = /^\.\/configSchema[^/]*\.js$/;

// スキーマ定義の初期化式から括弧・as・satisfies を取り除く。
function unwrapSchemaInitializer(node) {
  let current = node;
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

// トップレベルの変数宣言が export 修飾子を持つかを判定する。
function hasExportModifier(statement) {
  if (!statement.modifiers) {
    return false;
  }
  return statement.modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

// ファイル内のトップレベル const 宣言と ./configSchema*.js からの named import を集める。
// envShape の組み立てに使う宣言だけをたどるため、let/var や別モジュールからの import は対象外にする。
function indexConfigFile(sourceFile) {
  const localConsts = new Map();
  const exportedConsts = new Map();
  const schemaImports = new Map();

  for (const statement of sourceFile.statements) {
    if (
      ts.isImportDeclaration(statement)
      && ts.isStringLiteralLike(statement.moduleSpecifier)
      && CONFIG_SCHEMA_IMPORT_PATTERN.test(statement.moduleSpecifier.text)
      && statement.importClause?.namedBindings
      && ts.isNamedImports(statement.importClause.namedBindings)
    ) {
      const targetRelPath = `core/${statement.moduleSpecifier.text.slice(2, -3)}.ts`;
      for (const specifier of statement.importClause.namedBindings.elements) {
        const importedName = (specifier.propertyName ?? specifier.name).text;
        schemaImports.set(specifier.name.text, { targetRelPath, importedName });
      }
      continue;
    }

    if (!ts.isVariableStatement(statement)) {
      continue;
    }
    const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
    if (!isConst) {
      continue;
    }
    const isExported = hasExportModifier(statement);
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer) {
        continue;
      }
      localConsts.set(declaration.name.text, declaration.initializer);
      if (isExported) {
        exportedConsts.set(declaration.name.text, declaration.initializer);
      }
    }
  }

  return { localConsts, exportedConsts, schemaImports };
}

// envShape のオブジェクトリテラルから環境変数キーを再帰的に抽出する。
// 解決できない spread、オブジェクトリテラル以外の宣言、計算されたキーは黙って飛ばさず失敗させる。
function extractConfigKeysFromObjectLiteral(objectLiteral, relativePath, state) {
  const sourceFile = state.sourceFiles.get(relativePath);
  const index = state.getFileIndex(relativePath);

  for (const property of objectLiteral.properties) {
    if (ts.isSpreadAssignment(property)) {
      extractSpreadConfigKeys(property, relativePath, sourceFile, index, state);
      continue;
    }
    if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) {
      state.errors.push(`${relativePath}:${getLineNumber(sourceFile, property)}: envShape に想定外のプロパティがあります`);
      continue;
    }
    if (
      ts.isComputedPropertyName(property.name)
      || (!ts.isIdentifier(property.name) && !ts.isStringLiteralLike(property.name))
    ) {
      const line = getLineNumber(sourceFile, property.name);
      state.errors.push(`${relativePath}:${line}: envShape に計算されたキー "${property.name.getText(sourceFile)}" があります`);
      continue;
    }
    const keyName = property.name.text;
    if (!state.configKeyLocations.has(keyName)) {
      state.configKeyLocations.set(keyName, `${relativePath}:${getLineNumber(sourceFile, property.name)}`);
    }
  }
}

// envShape 内の spread を同一ファイル const または ./configSchema*.js の export const へ解決する。
function extractSpreadConfigKeys(property, relativePath, sourceFile, index, state) {
  const line = getLineNumber(sourceFile, property);
  const spreadExpr = unwrapParenthesized(property.expression);
  if (!ts.isIdentifier(spreadExpr)) {
    state.errors.push(`${relativePath}:${line}: spread "${property.expression.getText(sourceFile)}" は識別子である必要があります`);
    return;
  }

  const targetName = spreadExpr.text;
  let targetRelPath = relativePath;
  let targetInit = index.localConsts.get(targetName);
  let visitKey = `${relativePath}#${targetName}`;

  if (!targetInit && index.schemaImports.has(targetName)) {
    const imported = index.schemaImports.get(targetName);
    targetRelPath = imported.targetRelPath;
    visitKey = `${targetRelPath}#${imported.importedName}`;
    if (!state.sourceFiles.has(targetRelPath)) {
      state.errors.push(`${relativePath}:${line}: spread "${targetName}" の import 先 ${targetRelPath} が見つかりません`);
      return;
    }
    targetInit = state.getFileIndex(targetRelPath).exportedConsts.get(imported.importedName);
  }

  if (!targetInit) {
    state.errors.push(`${relativePath}:${line}: spread "${targetName}" を解決できません`);
    return;
  }
  if (state.visiting.has(visitKey)) {
    state.errors.push(`${relativePath}:${line}: spread "${targetName}" が循環参照しています`);
    return;
  }

  const resolved = unwrapSchemaInitializer(targetInit);
  if (!ts.isObjectLiteralExpression(resolved)) {
    state.errors.push(`${relativePath}:${line}: spread "${targetName}" (${targetRelPath}) がオブジェクトリテラルではありません`);
    return;
  }

  state.visiting.add(visitKey);
  extractConfigKeysFromObjectLiteral(resolved, targetRelPath, state);
  state.visiting.delete(visitKey);
}

// src/core/config.ts の envShape を起点に、実際に使われる環境変数キーをすべて収集する。
function collectConfigKeysFromEntry(sourceFiles, configKeyLocations, errors) {
  const entrySourceFile = sourceFiles.get(CONFIG_ENTRY_PATH);
  if (!entrySourceFile) {
    errors.push(`${CONFIG_ENTRY_PATH} が見つからないため envShape を解析できません`);
    return;
  }

  const indexCache = new Map();
  const getFileIndex = (relativePath) => {
    if (!indexCache.has(relativePath)) {
      indexCache.set(relativePath, indexConfigFile(sourceFiles.get(relativePath)));
    }
    return indexCache.get(relativePath);
  };

  const envShapeInit = getFileIndex(CONFIG_ENTRY_PATH).localConsts.get("envShape");
  if (!envShapeInit) {
    errors.push(`${CONFIG_ENTRY_PATH}: const envShape の定義が見つかりません`);
    return;
  }

  const envShapeObject = unwrapSchemaInitializer(envShapeInit);
  if (!ts.isObjectLiteralExpression(envShapeObject)) {
    const line = getLineNumber(entrySourceFile, envShapeInit);
    errors.push(`${CONFIG_ENTRY_PATH}:${line}: envShape がオブジェクトリテラルではありません`);
    return;
  }

  extractConfigKeysFromObjectLiteral(envShapeObject, CONFIG_ENTRY_PATH, {
    sourceFiles,
    getFileIndex,
    visiting: new Set([`${CONFIG_ENTRY_PATH}#envShape`]),
    configKeyLocations,
    errors,
  });
}

// コードポイント順の比較関数。localeCompare は環境で並びが変わるため使わない。
export function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

// ファイル別の該当行一覧から、0件を除いてソートしたファイル別件数マップを作る。
function buildFileCountMap(locationsByFile) {
  const sorted = {};
  for (const file of [...locationsByFile.keys()].sort(compareStrings)) {
    const count = locationsByFile.get(file).length;
    if (count > 0) {
      sorted[file] = count;
    }
  }
  return sorted;
}

// src 配下の TypeScript ファイルを AST で解析し、4指標のファイル別件数・キー一覧・該当行を集計する。
export function collectRatchetMetrics(srcRoot = DEFAULT_SRC_ROOT) {
  const locationsByMetric = {
    productionUnsafeCasts: new Map(),
    testUnsafeCasts: new Map(),
    silentCatches: new Map(),
  };
  const configKeyLocations = new Map();
  const coreSourceFiles = new Map();
  const errors = [];

  const recordFinding = (metricKey, relativePath, line) => {
    const byFile = locationsByMetric[metricKey];
    if (!byFile.has(relativePath)) {
      byFile.set(relativePath, []);
    }
    byFile.get(relativePath).push(`${relativePath}:${line}`);
  };

  for (const filePath of listSourceFiles(srcRoot)) {
    const relativePath = toPosix(relative(srcRoot, filePath));
    if (isVendorFile(relativePath)) {
      continue;
    }

    const sourceText = readFileSync(filePath, "utf8");
    const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    if (relativePath.startsWith("core/") && !relativePath.endsWith(".spec.ts")) {
      coreSourceFiles.set(relativePath, sourceFile);
    }

    const isTest = isTestFile(relativePath);
    const rootScope = extendSilentFunctionScope(new Map(), sourceFile.statements);

    const visit = (node, silentFunctionScope) => {
      const nextScope = ts.isBlock(node)
        ? extendSilentFunctionScope(silentFunctionScope, node.statements)
        : silentFunctionScope;

      const unsafeCastTypeNode = getUnsafeCastTypeNode(node);
      if (unsafeCastTypeNode) {
        recordFinding(
          isTest ? "testUnsafeCasts" : "productionUnsafeCasts",
          relativePath,
          getLineNumber(sourceFile, unsafeCastTypeNode),
        );
      }

      if (!isTest) {
        if (isSilentPromiseRejectionCall(node, nextScope)) {
          // チェーン呼び出しでも .catch / .then の行を指すよう、メソッド名の位置を使う。
          recordFinding("silentCatches", relativePath, getLineNumber(sourceFile, node.expression.name));
        } else if (ts.isCatchClause(node) && isSilentBody(node.block)) {
          recordFinding("silentCatches", relativePath, getLineNumber(sourceFile, node));
        }
      }

      node.forEachChild((child) => visit(child, nextScope));
    };

    visit(sourceFile, rootScope);
  }

  collectConfigKeysFromEntry(coreSourceFiles, configKeyLocations, errors);

  return {
    snapshot: {
      productionUnsafeCasts: buildFileCountMap(locationsByMetric.productionUnsafeCasts),
      testUnsafeCasts: buildFileCountMap(locationsByMetric.testUnsafeCasts),
      silentCatches: buildFileCountMap(locationsByMetric.silentCatches),
      configKeys: [...configKeyLocations.keys()].sort(compareStrings),
    },
    locationsByMetric,
    configKeyLocations,
    errors,
  };
}
