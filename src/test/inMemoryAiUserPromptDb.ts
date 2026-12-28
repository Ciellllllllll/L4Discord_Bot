import type { Kysely } from "kysely";
import type { Database } from "../core/db/types.js";

export type InMemoryUserPromptRow = {
  user_id: string;
  prompt: string;
  updated_at: Date;
};

export type InMemoryAiUserPromptDb = {
  db: Kysely<Database>;
  rows: Map<string, InMemoryUserPromptRow>;
  insertCalls: string[];
};

export function createInMemoryAiUserPromptDb(options: {
  failInsertsFor?: Iterable<string>;
} = {}): InMemoryAiUserPromptDb {
  const rows = new Map<string, InMemoryUserPromptRow>();
  const insertCalls: string[] = [];
  const failInsertsFor = new Set(options.failInsertsFor ?? []);

  const db = {
    selectFrom(table: string) {
      if (table !== "ai_user_prompts") {
        throw new Error(`unexpected select from ${table}`);
      }
      let userId = "";
      const query = {
        select() {
          return query;
        },
        where(column: string, operator: string, value: unknown) {
          if (column === "user_id" && operator === "=") {
            userId = String(value);
          }
          return query;
        },
        async executeTakeFirst() {
          const row = rows.get(userId);
          return row ? { ...row, updated_at: new Date(row.updated_at.getTime()) } : undefined;
        },
      };
      return query;
    },
    insertInto(table: string) {
      if (table !== "ai_user_prompts") {
        throw new Error(`unexpected insert into ${table}`);
      }
      let row: InMemoryUserPromptRow | null = null;
      let doNothing = false;
      let update: { prompt?: string; updated_at?: Date } | null = null;
      const insert = {
        values(value: InMemoryUserPromptRow) {
          row = { ...value, updated_at: new Date(value.updated_at.getTime()) };
          return insert;
        },
        onConflict(build: (oc: unknown) => unknown) {
          build({
            column: (column: string) => {
              if (column !== "user_id") {
                throw new Error(`unexpected conflict column ${column}`);
              }
              return {
                doNothing: () => {
                  doNothing = true;
                  return insert;
                },
                doUpdateSet: (values: { prompt?: string; updated_at?: Date }) => {
                  update = values;
                  return insert;
                },
              };
            },
          });
          return insert;
        },
        async execute() {
          if (!row) {
            throw new Error("insert values are missing");
          }
          insertCalls.push(row.user_id);
          if (failInsertsFor.has(row.user_id)) {
            throw new Error("insert failed");
          }
          const existing = rows.get(row.user_id);
          if (!existing) {
            rows.set(row.user_id, row);
            return [];
          }
          if (doNothing || !update) {
            return [];
          }
          if (update.prompt !== undefined) {
            existing.prompt = update.prompt;
          }
          if (update.updated_at !== undefined) {
            existing.updated_at = new Date(update.updated_at.getTime());
          }
          return [];
        },
      };
      return insert;
    },
  };

  return { db: db as unknown as Kysely<Database>, rows, insertCalls };
}
