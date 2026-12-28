import * as fs from "node:fs";
import * as path from "node:path";
import type { Kysely } from "kysely";
import type { Database } from "../../core/db/types.js";

export type UserPromptStoreOptions = {
  db: Kysely<Database>;
  basePromptPath: string;
};

export type UserPromptImportOptions = {
  db: Kysely<Database>;
  userPromptDir: string;
  warn: (meta: Record<string, unknown>, message: string) => void;
};

const DEFAULT_BASE_PROMPT = "You are a helpful assistant. 簡潔に日本語で答えてください。";
const DEFAULT_BASE_PROMPT_RESOLVED = "You are a helpful assistant.";
const USER_PROMPT_FILE_NAME_PATTERN = /^(\d+)_prompt\.txt$/;

type BasePromptCacheEntry = {
  signature: string;
  template: string;
  resolved: string;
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

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    return String((error as { code: unknown }).code);
  }
  return error instanceof Error ? error.name : "unknown";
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

// 旧 USER_PROMPT_DIR のファイルを ai_user_prompts へ取り込む。
// ユーザー ID 形式の名前だけを対象にし、入力ファイルは変更も削除もしない。
export async function importUserPromptFiles(options: UserPromptImportOptions): Promise<void> {
  const dir = path.resolve(options.userPromptDir);

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    const code = errorCode(error);
    if (code !== "ENOENT") {
      options.warn({ code }, "failed to read user prompt directory");
    }
    return;
  }

  let notImportedCount = 0;
  let failedCount = 0;
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const match = USER_PROMPT_FILE_NAME_PATTERN.exec(entry.name);
    if (!match) {
      notImportedCount += 1;
      continue;
    }
    try {
      const filePath = path.join(dir, entry.name);
      const [stat, content] = await Promise.all([
        fs.promises.stat(filePath),
        fs.promises.readFile(filePath, "utf8"),
      ]);
      await options.db
        .insertInto("ai_user_prompts")
        .values({ user_id: match[1]!, prompt: content, updated_at: stat.mtime })
        .onConflict((oc) => oc.column("user_id").doNothing())
        .execute();
    } catch {
      notImportedCount += 1;
      failedCount += 1;
    }
  }
  if (notImportedCount > 0) {
    options.warn({ count: notImportedCount, failed: failedCount }, "user prompt files were not imported");
  }
}

export class UserPromptStore {
  private readonly db: Kysely<Database>;
  private readonly basePromptPath: string;
  private basePromptResolved: string;

  constructor(options: UserPromptStoreOptions) {
    this.db = options.db;
    this.basePromptPath = options.basePromptPath;
    const latest = this.refreshBasePrompt();
    this.basePromptResolved = latest.resolved;
  }

  refreshBasePrompt(): { template: string; resolved: string } {
    const latest = readBasePromptFile(this.basePromptPath);
    this.basePromptResolved = latest.resolved;
    return latest;
  }

  private async upsertPrompt(userId: string, prompt: string, updatedAt: Date): Promise<void> {
    await this.db
      .insertInto("ai_user_prompts")
      .values({ user_id: userId, prompt, updated_at: updatedAt })
      .onConflict((oc) =>
        oc.column("user_id").doUpdateSet({ prompt, updated_at: updatedAt }),
      )
      .execute();
  }

  async load(userId: string): Promise<string> {
    this.refreshBasePrompt();
    const row = await this.db
      .selectFrom("ai_user_prompts")
      .select(["prompt"])
      .where("user_id", "=", String(userId))
      .executeTakeFirst();
    if (!row) {
      return this.basePromptResolved;
    }
    return stripText(row.prompt) || this.basePromptResolved;
  }

  async save(userId: string, promptText: string): Promise<void> {
    this.refreshBasePrompt();
    const text = stripText(promptText) || this.basePromptResolved;
    await this.upsertPrompt(String(userId), text, new Date());
  }

  async replaceRaw(userId: string, fullPromptText: string): Promise<void> {
    const text = stripText(fullPromptText);
    if (!text) {
      return;
    }
    await this.upsertPrompt(String(userId), text, new Date());
  }

  async delete(userId: string): Promise<void> {
    // 行を消さずに空の本文を残し、起動時のファイル取り込みで古い内容が戻らないようにする。
    await this.upsertPrompt(String(userId), "", new Date());
  }

  async updatedAt(userId: string): Promise<Date | null> {
    const row = await this.db
      .selectFrom("ai_user_prompts")
      .select(["updated_at"])
      .where("user_id", "=", String(userId))
      .executeTakeFirst();
    return row?.updated_at ?? null;
  }
}
