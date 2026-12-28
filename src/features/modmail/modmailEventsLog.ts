import type { CoreDeps } from "../../core/deps.js";
import { nowIso } from "../../core/db/nowIso.js";
import { summarizeErrorForLog } from "../../core/logSafeError.js";

export async function logModmailEvent(
  ctx: Pick<CoreDeps, "ticketDb" | "log">,
  eventType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await ctx.ticketDb
      .insertInto("modmail_events")
      .values({
        event_type: eventType,
        payload: JSON.stringify(payload),
        created_at: nowIso(),
      })
      .execute();
  } catch (e) {
    ctx.log.warn({ err: summarizeErrorForLog(e), eventType }, "modmail event log failed");
  }
}
