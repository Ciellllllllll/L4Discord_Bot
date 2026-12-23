import assert from "node:assert/strict";
import test from "node:test";
import { ComponentType, type APIMessageTopLevelComponent } from "discord.js";
import { buildNewModelsMessage, type NewModelGroup } from "./modelTrackerCards.js";
import type { TrackedModel } from "./modelTrackerTypes.js";

/** メッセージ内のすべてのテキストを集める（Discord の4000字の上限は、この合計にかかる）。 */
function collectTexts(components: readonly unknown[]): string[] {
  const texts: string[] = [];
  for (const component of components as { type: ComponentType; content?: string }[]) {
    if (component.type === ComponentType.TextDisplay && component.content) {
      texts.push(component.content);
    }
    const children = (component as { components?: unknown[] }).components;
    if (children) {
      texts.push(...collectTexts(children));
    }
  }
  return texts;
}

function longModels(vendor: string): TrackedModel[] {
  return Array.from({ length: 20 }, (_, i) => {
    const modelId = `${"very-long-model-name-".repeat(4)}${i}`;
    return {
      key: `${vendor}:${modelId}`,
      vendor,
      modelId,
      name: "N".repeat(80),
      url: `https://huggingface.co/${vendor}/${modelId}`,
    };
  });
}

function group(vendor: string, models: TrackedModel[]): NewModelGroup {
  return { vendor, sourceLabel: "Hugging Face", sourceBadge: "公開リポジトリ", models };
}

const discoveredAt = new Date("2026-12-24T00:00:00Z");

test("new model message stays within Discord's 4000 character limit", () => {
  // Hugging Face のリポジトリ名は最大96字。長い ID・リンク・表示名が20件並んでも、上限に収める
  const message = buildNewModelsMessage(group("google", longModels("google")), discoveredAt, null);
  const texts = collectTexts(message.components);

  assert.ok(texts.join("").length < 4000);
  assert.ok(texts.some((text) => /ほか \d+ 件/.test(text)));
});

test("role mention is in the same message as the card and is the only allowed mention", () => {
  const models = longModels("google").slice(0, 1);
  const message = buildNewModelsMessage(group("google", models), discoveredAt, "role-google");

  const [mention, container] = message.components as APIMessageTopLevelComponent[];
  assert.equal(mention?.type, ComponentType.TextDisplay);
  assert.match(collectTexts([mention!])[0]!, /^<@&role-google>/);
  assert.equal(container?.type, ComponentType.Container);
  assert.deepEqual(message.allowedMentions, { roles: ["role-google"] });

  // ロールが無いときは、メンションの行を出さず、誰もメンションしない
  const silent = buildNewModelsMessage(group("google", models), discoveredAt, null);
  assert.equal(silent.components.length, 1);
  assert.deepEqual(silent.allowedMentions, { parse: [] });
});

test("known vendors get a logo thumbnail, unknown vendors do not", () => {
  const hasThumbnail = (vendor: string) => {
    const models = longModels(vendor).slice(0, 1);
    const message = buildNewModelsMessage(group(vendor, models), discoveredAt, null);
    return JSON.stringify(message.components).includes(`"type":${ComponentType.Thumbnail}`);
  };

  assert.equal(hasThumbnail("anthropic"), true);
  assert.equal(hasThumbnail("arcee-ai"), false);
});
