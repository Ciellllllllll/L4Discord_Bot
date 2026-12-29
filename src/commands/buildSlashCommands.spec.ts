import assert from "node:assert/strict";
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  PermissionFlagsBits,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from "discord.js";
import { buildSlashCommands } from "./buildSlashCommands.js";

// type が省略されたコマンドはチャット入力コマンド。型の都合で絞り込めないため、実行時に確認してから型を付ける。
function chatInputCommand(
  name: string,
  botProfile?: Parameters<typeof buildSlashCommands>[0],
): RESTPostAPIChatInputApplicationCommandsJSONBody | null {
  const command = buildSlashCommands(botProfile).find((candidate) => candidate.name === name);
  if (!command || (command.type !== undefined && command.type !== ApplicationCommandType.ChatInput)) {
    return null;
  }
  return command as RESTPostAPIChatInputApplicationCommandsJSONBody;
}

async function run(): Promise<void> {
  const q = chatInputCommand("q");
  assert.ok(q);
  assert.deepEqual(q.options?.map((option) => [option.name, option.type, option.required ?? false]), [
    ["text", ApplicationCommandOptionType.String, false],
    ["attachment", ApplicationCommandOptionType.Attachment, false],
  ]);

  assert.equal(chatInputCommand("survey"), null);
  assert.equal(chatInputCommand("survey", "production"), null);

  const survey = chatInputCommand("survey", "debug");
  assert.ok(survey);
  assert.equal("description" in survey ? survey.description : undefined, "Anonymous Surveyを手動で表示します(DEBUG用)");

  const view = chatInputCommand("view");
  assert.ok(view);
  assert.equal(view.default_member_permissions, PermissionFlagsBits.Administrator.toString());

  const adhd = chatInputCommand("adhd");
  assert.ok(adhd);
  assert.equal(adhd.default_member_permissions, PermissionFlagsBits.Administrator.toString());
  assert.deepEqual(adhd.options?.map((option) => option.name), ["add", "remove", "list", "scan_now"]);

  const modelTracker = chatInputCommand("model_tracker");
  assert.ok(modelTracker);
  assert.equal(modelTracker.default_member_permissions, PermissionFlagsBits.Administrator.toString());
  assert.deepEqual(modelTracker.options?.map((option) => option.name), ["on", "off", "role", "status"]);
  const roleSubcommand = modelTracker.options?.find((option) => option.name === "role");
  const roleOptions = roleSubcommand && "options" in roleSubcommand ? roleSubcommand.options ?? [] : [];
  const vendorOption = roleOptions.find((option) => option.name === "vendor");
  // Discord の選択肢は25個まで。超えるとコマンドの登録自体が失敗する
  const vendorChoices = vendorOption && "choices" in vendorOption ? vendorOption.choices ?? [] : [];
  assert.ok(vendorChoices.length > 0 && vendorChoices.length <= 25);

  const bokete = chatInputCommand("bokete");
  assert.ok(bokete);
  assert.equal("description" in bokete ? bokete.description : undefined, "Boketeを1件表示します");
  assert.equal(bokete.default_member_permissions, undefined);

  const bokeru = chatInputCommand("bokeru");
  assert.ok(bokeru);
  assert.equal(bokeru.default_member_permissions, undefined);
  assert.deepEqual(bokeru.options?.map((option) => option.name), ["start", "ranking"]);

  const gif = chatInputCommand("gif");
  assert.ok(gif);
  assert.equal(gif.default_member_permissions, PermissionFlagsBits.Administrator.toString());
  assert.deepEqual(gif.options?.map((option) => option.name), ["set", "show", "clear"]);
  const set = gif.options?.find((option) => option.name === "set");
  const setOptions = set && "options" in set ? set.options ?? [] : [];
  assert.deepEqual(setOptions.map((option) => option.name), [
    "trigger_url",
    "response_url",
  ]);
  assert.deepEqual(
    setOptions.map((option) => "max_length" in option ? option.max_length : undefined),
    [900, 900],
  );

  const show = chatInputCommand("show");
  assert.ok(show);
  assert.equal(show.default_member_permissions, PermissionFlagsBits.Administrator.toString());
  assert.deepEqual(show.options?.map((option) => option.name), ["year"]);

  const moduleCommand = {
    name: "module_command",
    description: "module command",
    type: ApplicationCommandType.ChatInput,
  };
  const combined = buildSlashCommands("production", [moduleCommand]);
  assert.equal(combined.at(-1)?.name, "module_command");
  assert.equal(combined.length, buildSlashCommands("production").length + 1);
  assert.throws(
    () => buildSlashCommands("production", [{ ...moduleCommand, name: "q" }]),
    /q/,
  );
  assert.throws(
    () => buildSlashCommands("production", [moduleCommand, moduleCommand]),
    /module_command/,
  );
}

void run()
  .then(() => {
    console.log("buildSlashCommands.spec.ts: all assertions passed");
  })
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
