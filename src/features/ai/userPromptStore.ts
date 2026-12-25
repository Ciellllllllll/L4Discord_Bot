import * as fs from "node:fs";
import * as path from "node:path";

export type UserPromptStoreOptions = {
  basePromptPath: string;
  userPromptDir: string;
  warn?: (meta: Record<string, unknown>, message: string) => void;
};

const DEFAULT_BASE_PROMPT = "You are a helpful assistant. 簡潔に日本語で答えてください。";
const DEFAULT_BASE_PROMPT_RESOLVED = "You are a helpful assistant.";

type BasePromptCacheEntry = {
  signature: string;
  template: string;
  resolved: string;
};

type UserPromptCacheEntry = {
  signature: string;
  text?: string;
};

const basePromptCache = new Map<string, BasePromptCacheEntry>();

function stripText(text: string): string {
  return String(text || "").trim();
}

function buildFileSignature(stat: fs.Stats): string {
  return `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
}

function toBasePromptResult(template: string): { template: string; resolved: string } {
  return {
    template,
    resolved: stripText(template) || DEFAULT_BASE_PROMPT_RESOLVED,
  };
}

export function sanitizePromptFileUserName(userName: string): string {
  const base = stripText(userName)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ");
  const cleaned = base.replace(/[. ]+$/g, "");
  if (!cleaned) return "user";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) {
    return `${cleaned}_user`;
  }
  return cleaned;
}

export function sanitizePromptFileUserId(userId: string): string {
  const trimmed = stripText(userId);
  if (/^\d+$/.test(trimmed)) return trimmed;
  return sanitizePromptFileUserName(trimmed || "user");
}

// ベースプロンプトは mtime・ctime・サイズが同じ間だけキャッシュを使い、外部編集は stat の変化で検知する。
export function readBasePromptFile(filePath: string): { template: string; resolved: string } {
  const file = path.resolve(filePath);

  // ファイルのメタデータを確認し、消えていれば既定のプロンプトへ戻す
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    basePromptCache.delete(file);
    return toBasePromptResult(DEFAULT_BASE_PROMPT);
  }

  // 前回と同じメタデータなら、読み込み済みの内容を返す
  const signature = buildFileSignature(stat);
  const cached = basePromptCache.get(file);
  if (cached && cached.signature === signature) {
    return { template: cached.template, resolved: cached.resolved };
  }

  // メタデータが変わっていれば読み直し、結果をキャッシュする
  let template = DEFAULT_BASE_PROMPT;
  try {
    const raw = fs.readFileSync(file, "utf8");
    if (stripText(raw)) {
      template = raw;
    }
  } catch (err) {
    console.warn(`failed to read base prompt file: ${file}`, err);
    basePromptCache.delete(file);
    return toBasePromptResult(DEFAULT_BASE_PROMPT);
  }
  const result = toBasePromptResult(template);
  basePromptCache.set(file, { signature, ...result });
  return result;
}

export class UserPromptStore {
  private readonly userPromptPaths = new Map<string, string>();
  private readonly userPromptFileCache = new Map<string, UserPromptCacheEntry>();
  private basePromptTemplate: string;
  private basePromptResolved: string;

  constructor(private readonly options: UserPromptStoreOptions) {
    fs.mkdirSync(path.resolve(this.options.userPromptDir), { recursive: true });
    const latest = this.refreshBasePrompt();
    this.basePromptTemplate = latest.template;
    this.basePromptResolved = latest.resolved;
  }

  refreshBasePrompt(): { template: string; resolved: string } {
    const latest = readBasePromptFile(this.options.basePromptPath);
    this.basePromptTemplate = latest.template;
    this.basePromptResolved = latest.resolved;
    return latest;
  }

  private userPromptPath(userId: string): string {
    const fileName = `${sanitizePromptFileUserId(userId)}_prompt.txt`;
    return path.join(path.resolve(this.options.userPromptDir), fileName);
  }

  private legacyUserPromptPath(userName: string): string {
    const fileName = `${sanitizePromptFileUserName(userName)}_prompt.txt`;
    return path.join(path.resolve(this.options.userPromptDir), fileName);
  }

  private statUserPromptFile(filePath: string): fs.Stats | null {
    try {
      return fs.statSync(filePath);
    } catch {
      this.userPromptFileCache.delete(filePath);
      return null;
    }
  }

  private rememberUserPromptStat(filePath: string, stat: fs.Stats | null): void {
    if (!stat) {
      this.userPromptFileCache.delete(filePath);
      return;
    }

    const signature = buildFileSignature(stat);
    const cached = this.userPromptFileCache.get(filePath);
    if (!cached || cached.signature !== signature) {
      this.userPromptFileCache.set(filePath, { signature });
    }
  }

  private readUserPromptText(filePath: string, stat: fs.Stats | null): string | null {
    if (!stat) {
      return null;
    }

    // stat がキャッシュ作成時と同じなら、保存済みの本文を返す
    const signature = buildFileSignature(stat);
    const cached = this.userPromptFileCache.get(filePath);
    if (cached && cached.signature === signature && cached.text !== undefined) {
      return cached.text;
    }

    // 外部編集でメタデータが変わったときだけ読み直す
    try {
      const text = fs.readFileSync(filePath, "utf8");
      this.userPromptFileCache.set(filePath, { signature, text });
      return text;
    } catch {
      this.userPromptFileCache.delete(filePath);
      return null;
    }
  }

  private ensureUserPromptFile(
    userId: string,
    resolvedUserName: string,
  ): { filePath: string; stat: fs.Stats | null } {
    this.refreshBasePrompt();
    const uid = String(userId);
    const nextPath = this.userPromptPath(uid);
    const prevPath = this.userPromptPaths.get(uid);
    const legacyPath = this.legacyUserPromptPath(resolvedUserName);

    // ファイルの存在確認は 1 回の stat にまとめ、読み込みキャッシュの確認にも使う
    let nextStat = this.statUserPromptFile(nextPath);

    // 旧パスのファイルが残っていて新しいファイルが無い場合だけ移行する
    if (!nextStat) {
      const prevExists = Boolean(
        prevPath && prevPath !== nextPath && this.statUserPromptFile(prevPath),
      );
      if (prevExists && prevPath) {
        try {
          fs.copyFileSync(prevPath, nextPath);
        } catch (err) {
          this.options.warn?.({ err, path: nextPath }, "failed to migrate user prompt file");
        }
        nextStat = this.statUserPromptFile(nextPath);
      } else if (legacyPath !== nextPath && this.statUserPromptFile(legacyPath)) {
        try {
          fs.copyFileSync(legacyPath, nextPath);
        } catch (err) {
          this.options.warn?.({ err, path: nextPath }, "failed to migrate legacy user prompt file");
        }
        nextStat = this.statUserPromptFile(nextPath);
      }
    }

    // ファイルが無ければベースプロンプトで新規作成する
    if (!nextStat) {
      try {
        fs.writeFileSync(nextPath, this.basePromptTemplate, "utf8");
      } catch (err) {
        this.options.warn?.({ err, path: nextPath }, "failed to create user prompt file");
      }
      nextStat = this.statUserPromptFile(nextPath);
    }

    this.rememberUserPromptStat(nextPath, nextStat);
    this.userPromptPaths.set(uid, nextPath);
    return { filePath: nextPath, stat: nextStat };
  }

  load(userId: string, resolvedUserName: string): string {
    const { filePath, stat } = this.ensureUserPromptFile(userId, resolvedUserName);
    const text = this.readUserPromptText(filePath, stat);
    if (text === null) {
      return this.basePromptResolved;
    }
    return stripText(text) || this.basePromptResolved;
  }

  save(userId: string, resolvedUserName: string, promptText: string): void {
    const { filePath } = this.ensureUserPromptFile(userId, resolvedUserName);
    const text = stripText(promptText) || this.basePromptResolved;
    try {
      fs.writeFileSync(filePath, text, "utf8");
    } catch (err) {
      this.options.warn?.({ err, path: filePath }, "failed to write user prompt file");
    } finally {
      // 保存した内容を次の読み込みで必ず読み直す
      this.userPromptFileCache.delete(filePath);
    }
  }

  replaceRaw(userId: string, fullPromptText: string): void {
    const uid = String(userId);
    fs.mkdirSync(path.resolve(this.options.userPromptDir), { recursive: true });
    const filePath = this.userPromptPath(uid);
    const text = stripText(fullPromptText);
    if (!text) return;
    try {
      fs.writeFileSync(filePath, text, "utf8");
    } catch (err) {
      this.options.warn?.({ err, path: filePath }, "failed to write user prompt file");
    } finally {
      // 書き換えた内容を次の読み込みで必ず読み直す
      this.userPromptFileCache.delete(filePath);
    }
    this.userPromptPaths.set(uid, filePath);
  }

  updatedAt(userId: string, resolvedUserName: string): Date | null {
    const { stat } = this.ensureUserPromptFile(userId, resolvedUserName);
    return stat ? stat.mtime : null;
  }
}
