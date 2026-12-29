import assert from "node:assert/strict";
import test from "node:test";
import { raceWithSignal } from "./abortRace.js";

test("raceWithSignal rejects immediately with the abort reason when the signal is already aborted", async () => {
  const reason = new Error("already aborted");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await assert.rejects(
      Promise.race([
        raceWithSignal(new Promise<never>(() => undefined), AbortSignal.abort(reason)),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("raceWithSignal did not reject")), 500);
        }),
      ]),
      (error) => error === reason,
    );
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
});
