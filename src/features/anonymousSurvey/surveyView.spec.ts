import assert from "node:assert/strict";
import { test } from "node:test";
import { ANONYMOUS_SURVEY_VIEW_PREFIX, handleAnonymousSurveyViewButton } from "./surveyView.js";

test("handleAnonymousSurveyViewButton reads the existing page customId", async () => {
  const replies: unknown[] = [];
  const interaction = {
    customId: `${ANONYMOUS_SURVEY_VIEW_PREFIX}1`,
    inGuild: () => false,
    guildId: null,
    member: null,
    reply: async (payload: unknown) => {
      replies.push(payload);
    },
  };

  const handled = await handleAnonymousSurveyViewButton(interaction as never, {} as never);

  assert.equal(handled, true);
  assert.equal(replies.length, 1);
});

test("handleAnonymousSurveyViewButton ignores non-numeric pages and other prefixes", async () => {
  for (const customId of [`${ANONYMOUS_SURVEY_VIEW_PREFIX}abc`, "other:view:1"]) {
    const replies: unknown[] = [];
    const interaction = {
      customId,
      inGuild: () => false,
      guildId: null,
      member: null,
      reply: async (payload: unknown) => {
        replies.push(payload);
      },
    };

    const handled = await handleAnonymousSurveyViewButton(interaction as never, {} as never);

    assert.equal(handled, false);
    assert.equal(replies.length, 0);
  }
});
