import assert from "node:assert/strict";
import { ApplicationCommandType, PermissionFlagsBits, type RESTPostAPIChatInputApplicationCommandsJSONBody } from "discord.js";
import { buildSlashCommands } from "./buildSlashCommands.js";

const registered = buildSlashCommands().find((candidate) => candidate.name === "switch");
assert.ok(registered, "/switch must be registered");
assert.ok(
  registered.type === undefined || registered.type === ApplicationCommandType.ChatInput,
  "/switch must be a chat input command",
);
const command = registered as RESTPostAPIChatInputApplicationCommandsJSONBody;
assert.equal(command.default_member_permissions, PermissionFlagsBits.Administrator.toString());
const provider = command.options?.find((option) => option.name === "provider") as
  | { required?: boolean; choices?: Array<{ value: string | number }> }
  | undefined;
assert.equal(provider?.required, true);
assert.deepEqual(provider?.choices?.map((choice) => choice.value), [
  "openai_gpt56",
  "openai_gpt54_mini",
  "deepseek",
  "openrouter",
  "gemini",
]);

console.log("switchCommand.spec.ts: all assertions passed");
