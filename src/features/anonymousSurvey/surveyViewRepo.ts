import { sql, type Kysely } from "kysely";
import type { Database } from "../../core/db/types.js";

// 匿名アンケートの結果の集計。

// 自由記述を含むため、メッセージ全体のテキスト上限（4000 字）に収まる件数にする
export const ANONYMOUS_SURVEY_VIEW_PAGE_SIZE = 5;

export type AnonymousSurveyView = {
  totalResponses: number;
  averageRating: number | null;
  ratingCounts: [number, number, number, number, number];
  improvementCount: number;
  bugReportCount: number;
  responses: Array<{ rating: number | null; improvement: string | null; bugReport: string | null; createdAt: string }>;
  page: number;
  totalPages: number;
};

function toFiniteNumber(value: unknown): number {
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : 0;
}

function toCreatedAt(value: Date | string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

export async function getAnonymousSurveyView(
  db: Kysely<Database>,
  guildId: string,
  requestedPage: number,
): Promise<AnonymousSurveyView> {
  const summary = await db
    .selectFrom("anonymous_survey_responses")
    .select([
      sql<number>`count(*)`.as("totalResponses"),
      sql<number | null>`avg(rating)`.as("averageRating"),
      sql<number>`count(improvement)`.as("improvementCount"),
      sql<number>`count(bug_report)`.as("bugReportCount"),
    ])
    .where("guild_id", "=", guildId)
    .executeTakeFirstOrThrow();
  const totalResponses = toFiniteNumber(summary.totalResponses);
  const totalPages = Math.max(1, Math.ceil(totalResponses / ANONYMOUS_SURVEY_VIEW_PAGE_SIZE));
  const page = Math.min(Math.max(0, Math.trunc(requestedPage)), totalPages - 1);
  const countRows = await db
    .selectFrom("anonymous_survey_responses")
    .select("rating")
    .select((expressionBuilder) => expressionBuilder.fn.count<number>("id").as("count"))
    .where("guild_id", "=", guildId)
    .groupBy("rating")
    .execute();
  const ratingCounts: [number, number, number, number, number] = [0, 0, 0, 0, 0];
  for (const row of countRows) {
    if (row.rating !== null && row.rating >= 1 && row.rating <= 5) ratingCounts[row.rating - 1] = toFiniteNumber(row.count);
  }
  const rows = await db
    .selectFrom("anonymous_survey_responses")
    .select(["rating", "improvement", "bug_report", "created_at"])
    .where("guild_id", "=", guildId)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(ANONYMOUS_SURVEY_VIEW_PAGE_SIZE)
    .offset(page * ANONYMOUS_SURVEY_VIEW_PAGE_SIZE)
    .execute();
  const averageRating = summary.averageRating === null ? null : toFiniteNumber(summary.averageRating);
  return {
    totalResponses,
    averageRating,
    ratingCounts,
    improvementCount: toFiniteNumber(summary.improvementCount),
    bugReportCount: toFiniteNumber(summary.bugReportCount),
    responses: rows.map((row) => ({
      rating: row.rating,
      improvement: row.improvement,
      bugReport: row.bug_report,
      createdAt: toCreatedAt(row.created_at),
    })),
    page,
    totalPages,
  };
}
