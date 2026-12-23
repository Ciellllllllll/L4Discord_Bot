import assert from "node:assert/strict";
import test from "node:test";
import { buildNewModelsCard } from "./modelTrackerCards.js";
import type { TrackedModel } from "./modelTrackerTypes.js";

test("new model card stays within Discord's 4000 character limit for long model IDs", () => {
  // Hugging Face のリポジトリ名は最大96字。長い ID とリンクが20件並ぶと4000字を超える
  const models: TrackedModel[] = Array.from({ length: 20 }, (_, i) => {
    const modelId = `${"very-long-model-name-".repeat(4)}${i}`;
    return {
      key: `google:${modelId}`,
      vendor: "google",
      modelId,
      name: "N".repeat(80),
      url: `https://huggingface.co/google/${modelId}`,
    };
  });

  const card = buildNewModelsCard(
    { vendor: "google", sourceLabel: "Hugging Face", models },
    new Date("2026-12-24T00:00:00Z"),
  );
  const text = card.toText();

  assert.ok(text.length < 4000);
  assert.match(text, /ほか \d+ 件/);
});
