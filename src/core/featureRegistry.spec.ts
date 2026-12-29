import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ApplicationCommandType,
  MessageFlags,
  type ButtonInteraction,
  type ChannelSelectMenuInteraction,
  type Message,
  type ModalSubmitInteraction,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
  type StringSelectMenuInteraction,
} from "discord.js";
import pino from "pino";
import { loadConfig } from "./config.js";
import type { CoreDeps } from "./deps.js";
import type {
  CommandRoute,
  FeatureHandlers,
  FeatureModule,
  MessageRoute,
  ScheduledJob,
} from "./featureModule.js";
import {
  createFeatureRegistry,
  type FeatureRegistry,
  type FeatureRegistryOptions,
} from "./featureRegistry.js";

type TestDeps = Pick<CoreDeps, "config" | "log">;

function createDeps(
  profile: "production" | "debug" = "production",
): { deps: TestDeps; logLines: string[] } {
  const config = loadConfig({
    BOT_PROFILE: profile,
    DISCORD_TOKEN: "token",
    DISCORD_CLIENT_ID: "client",
    GUILD_ID: "guild-1",
    OWNER_ID: "owner",
    ADMIN_ROLE_ID: "admin",
    DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/l4discord_test",
  });
  const logLines: string[] = [];
  const log = pino({ level: "warn" }, {
    write: (line: string) => {
      logLines.push(line);
    },
  });
  return { deps: { config, log }, logLines };
}

function parseLogLines(lines: string[]): Array<Record<string, unknown>> {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function createModule(name: string, handlers: FeatureHandlers): FeatureModule<TestDeps> {
  return {
    name,
    create() {
      return handlers;
    },
  };
}

function commandDefinition(name: string): RESTPostAPIChatInputApplicationCommandsJSONBody {
  return {
    name,
    description: "test command",
    type: ApplicationCommandType.ChatInput,
  };
}

function commandRoute(
  name: string | ((botProfile: "production" | "debug") => string | null),
): CommandRoute {
  const definition = typeof name === "function"
    ? (botProfile: "production" | "debug") => {
      const resolved = name(botProfile);
      return resolved === null ? null : commandDefinition(resolved);
    }
    : commandDefinition(name);
  return {
    definition,
    async execute() {},
  };
}

type FakeComponentOverrides = {
  guildId?: string | null;
  replied?: boolean;
  deferred?: boolean;
};

function createFakeComponentInteraction(
  customId: string,
  overrides: FakeComponentOverrides = {},
) {
  const replies: unknown[] = [];
  const interaction = {
    id: "interaction-1",
    customId,
    guildId: overrides.guildId === undefined ? "guild-1" : overrides.guildId,
    replied: overrides.replied ?? false,
    deferred: overrides.deferred ?? false,
    async reply(payload: unknown): Promise<unknown> {
      replies.push(payload);
      return payload;
    },
  };
  return { interaction, replies };
}

function fakeButtonInteraction(
  customId: string,
  overrides: FakeComponentOverrides = {},
): ButtonInteraction {
  return createFakeComponentInteraction(customId, overrides).interaction as ButtonInteraction;
}

function fakeModalInteraction(
  customId: string,
  overrides: FakeComponentOverrides = {},
): ModalSubmitInteraction {
  return createFakeComponentInteraction(customId, overrides).interaction as ModalSubmitInteraction;
}

function fakeStringSelectInteraction(
  customId: string,
  overrides: FakeComponentOverrides = {},
): StringSelectMenuInteraction {
  return createFakeComponentInteraction(customId, overrides).interaction as StringSelectMenuInteraction;
}

function fakeChannelSelectInteraction(
  customId: string,
  overrides: FakeComponentOverrides = {},
): ChannelSelectMenuInteraction {
  return createFakeComponentInteraction(customId, overrides).interaction as ChannelSelectMenuInteraction;
}

function fakeMessage(overrides: {
  guildId?: string | null;
  authorBot?: boolean;
} = {}): Message {
  return {
    guildId: overrides.guildId === undefined ? "guild-1" : overrides.guildId,
    author: { bot: overrides.authorBot ?? false },
    content: "hello",
  } as Message;
}

function createTimerHandle(): NodeJS.Timeout {
  const handle = setTimeout(() => undefined, 60_000);
  handle.unref();
  return handle;
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("registry creates each module once with the shared deps", () => {
  const { deps } = createDeps();
  const receivedDeps: TestDeps[] = [];
  const modules: FeatureModule<TestDeps>[] = [
    {
      name: "alpha",
      create(moduleDeps) {
        receivedDeps.push(moduleDeps);
        return {};
      },
    },
    createModule("beta", {}),
  ];

  createFeatureRegistry(modules, deps);

  assert.equal(receivedDeps.length, 1);
  assert.equal(receivedDeps[0], deps);
});

test("registry rejects duplicate module names", () => {
  const { deps } = createDeps();
  assert.throws(
    () => createFeatureRegistry([createModule("same", {}), createModule("same", {})], deps),
    /same/,
  );
});

test("registry resolves commands per bot profile and finds them by current profile name", () => {
  const production = createDeps("production");
  const registry = createFeatureRegistry([
    createModule("commands", {
      commands: [
        commandRoute("q"),
        commandRoute((profile) => (profile === "production" ? "prod_only" : null)),
        commandRoute((profile) => (profile === "debug" ? "debug_only" : null)),
      ],
    }),
  ], production.deps);

  assert.deepEqual(
    registry.getSlashCommandDefinitions("production").map((command) => command.name),
    ["q", "prod_only"],
  );
  assert.deepEqual(
    registry.getSlashCommandDefinitions("debug").map((command) => command.name),
    ["q", "debug_only"],
  );
  assert.equal(registry.findCommand("q")?.definition instanceof Function, false);
  assert.ok(registry.findCommand("prod_only"));
  assert.equal(registry.findCommand("debug_only"), undefined);

  const debug = createDeps("debug");
  const debugRegistry = createFeatureRegistry([
    createModule("commands", {
      commands: [
        commandRoute("q"),
        commandRoute((profile) => (profile === "production" ? "prod_only" : null)),
        commandRoute((profile) => (profile === "debug" ? "debug_only" : null)),
      ],
    }),
  ], debug.deps);
  assert.ok(debugRegistry.findCommand("debug_only"));
  assert.equal(debugRegistry.findCommand("prod_only"), undefined);
});

test("registry rejects duplicate command names in the current profile and in both profiles", () => {
  const production = createDeps("production");
  assert.throws(
    () => createFeatureRegistry([
      createModule("first", { commands: [commandRoute("q")] }),
      createModule("second", { commands: [commandRoute("q")] }),
    ], production.deps),
    /q/,
  );

  // 現在が production でも、debug だけで重複するコマンドは起動時に検出する。
  assert.throws(
    () => createFeatureRegistry([
      createModule("first", { commands: [commandRoute("shared")] }),
      createModule("second", {
        commands: [commandRoute((profile) => (profile === "debug" ? "shared" : null))],
      }),
    ], production.deps),
    /shared/,
  );
});

test("registry rejects empty prefixes and duplicate prefixes for every component kind", () => {
  const { deps } = createDeps();
  assert.throws(
    () => createFeatureRegistry([
      createModule("empty", {
        components: [{ kind: "button", prefix: "", async handle() {} }],
      }),
    ], deps),
    /prefix/,
  );

  const kinds = ["button", "modal", "stringSelect", "channelSelect"] as const;
  for (const kind of kinds) {
    assert.throws(
      () => createFeatureRegistry([
        createModule("first", {
          components: [{ kind, prefix: "preview:", async handle() {} }],
        }),
        createModule("second", {
          components: [{ kind, prefix: "preview:", async handle() {} }],
        }),
      ], deps),
      /preview:/,
    );
  }

  // 種類が違えば同じ prefix を登録できる。
  const registry = createFeatureRegistry([
    createModule("both", {
      components: [
        { kind: "button", prefix: "shared:", async handle() {} },
        { kind: "modal", prefix: "shared:", async handle() {} },
        { kind: "stringSelect", prefix: "shared:", async handle() {} },
        { kind: "channelSelect", prefix: "shared:", async handle() {} },
      ],
    }),
  ], deps);
  assert.ok(registry);
});

test("registry chooses the longest matching prefix even when the longer prefix is registered first", async () => {
  const { deps } = createDeps();
  const calls: string[] = [];
  const registry = createFeatureRegistry([
    createModule("long-first", {
      components: [
        {
          kind: "button",
          prefix: "preview:refresh:",
          async handle(interaction) {
            calls.push(`refresh:${interaction.customId}`);
            return true;
          },
        },
        {
          kind: "button",
          prefix: "preview:",
          async handle(interaction) {
            calls.push(`preview:${interaction.customId}`);
            return true;
          },
        },
      ],
    }),
  ], deps);

  assert.equal(await registry.dispatchButton(fakeButtonInteraction("preview:refresh:1")), true);
  assert.equal(await registry.dispatchButton(fakeButtonInteraction("preview:other")), true);
  assert.deepEqual(calls, ["refresh:preview:refresh:1", "preview:preview:other"]);
});

test("registry dispatches components by the longest matching prefix and keeps separators verbatim", async () => {
  const { deps } = createDeps();
  const calls: string[] = [];
  const registry = createFeatureRegistry([
    createModule("preview", {
      components: [
        {
          kind: "button",
          prefix: "preview:",
          async handle(interaction) {
            calls.push(`preview:${interaction.customId}`);
            return true;
          },
        },
        {
          kind: "button",
          prefix: "preview:refresh:",
          async handle(interaction) {
            calls.push(`refresh:${interaction.customId}`);
            return true;
          },
        },
        {
          kind: "button",
          prefix: "appeal_rcv|",
          async handle(interaction) {
            calls.push(`appeal:${interaction.customId}`);
            return true;
          },
        },
      ],
    }),
  ], deps);

  assert.equal(await registry.dispatchButton(fakeButtonInteraction("preview:refresh:1")), true);
  assert.equal(await registry.dispatchButton(fakeButtonInteraction("preview:other")), true);
  assert.equal(await registry.dispatchButton(fakeButtonInteraction("appeal_rcv|42")), true);
  assert.equal(await registry.dispatchButton(fakeButtonInteraction("appeal_other|42")), false);
  assert.deepEqual(calls, [
    "refresh:preview:refresh:1",
    "preview:preview:other",
    "appeal:appeal_rcv|42",
  ]);
});

test("registry dispatch returns false only when a matching handler returns false or nothing matches", async () => {
  const { deps } = createDeps();
  let result: boolean | void = undefined;
  const registry = createFeatureRegistry([
    createModule("toggle", {
      components: [
        {
          kind: "button",
          prefix: "toggle:",
          async handle() {
            return result;
          },
        },
      ],
    }),
  ], deps);

  assert.equal(await registry.dispatchButton(fakeButtonInteraction("unmatched")), false);
  assert.equal(await registry.dispatchButton(fakeButtonInteraction("toggle:1")), true);

  result = true;
  assert.equal(await registry.dispatchButton(fakeButtonInteraction("toggle:1")), true);

  result = false;
  assert.equal(await registry.dispatchButton(fakeButtonInteraction("toggle:1")), false);
});

test("registry dispatches modal, string select, and channel select routes for their own kinds", async () => {
  const { deps } = createDeps();
  const calls: string[] = [];
  const registry = createFeatureRegistry([
    createModule("kinds", {
      components: [
        {
          kind: "modal",
          prefix: "modal:",
          async handle(interaction) {
            calls.push(`modal:${interaction.customId}`);
            return true;
          },
        },
        {
          kind: "stringSelect",
          prefix: "select:",
          async handle(interaction) {
            calls.push(`string:${interaction.customId}`);
            return true;
          },
        },
        {
          kind: "channelSelect",
          prefix: "channel:",
          async handle(interaction) {
            calls.push(`channel:${interaction.customId}`);
            return true;
          },
        },
      ],
    }),
  ], deps);

  assert.equal(await registry.dispatchModal(fakeModalInteraction("modal:1")), true);
  assert.equal(await registry.dispatchStringSelect(fakeStringSelectInteraction("select:1")), true);
  assert.equal(await registry.dispatchChannelSelect(fakeChannelSelectInteraction("channel:1")), true);
  assert.equal(await registry.dispatchModal(fakeModalInteraction("select:1")), false);
  assert.equal(await registry.dispatchStringSelect(fakeStringSelectInteraction("modal:1")), false);
  assert.equal(await registry.dispatchChannelSelect(fakeChannelSelectInteraction("modal:1")), false);
  assert.deepEqual(calls, ["modal:modal:1", "string:select:1", "channel:channel:1"]);
});

type FakeComponentInteraction = ReturnType<typeof createFakeComponentInteraction>["interaction"];

const componentDispatchCases: Array<{
  kind: "button" | "modal" | "stringSelect" | "channelSelect";
  dispatch: (registry: FeatureRegistry, interaction: FakeComponentInteraction) => Promise<boolean>;
}> = [
  {
    kind: "button",
    dispatch: (registry, interaction) => registry.dispatchButton(interaction as ButtonInteraction),
  },
  {
    kind: "modal",
    dispatch: (registry, interaction) => registry.dispatchModal(interaction as ModalSubmitInteraction),
  },
  {
    kind: "stringSelect",
    dispatch: (registry, interaction) => registry.dispatchStringSelect(interaction as StringSelectMenuInteraction),
  },
  {
    kind: "channelSelect",
    dispatch: (registry, interaction) => registry.dispatchChannelSelect(interaction as ChannelSelectMenuInteraction),
  },
];

for (const componentCase of componentDispatchCases) {
  test(`${componentCase.kind} route rejects interactions outside the target guild with an ephemeral reply`, async () => {
    const { deps, logLines } = createDeps();
    let handled = false;
    const registry = createFeatureRegistry([
      createModule("outside", {
        components: [{
          kind: componentCase.kind,
          prefix: "outside:",
          async handle() {
            handled = true;
            return true;
          },
        }],
      }),
    ], deps);

    const unhandled = createFakeComponentInteraction("outside:1", { guildId: "other-guild" });
    assert.equal(await componentCase.dispatch(registry, unhandled.interaction), true);
    assert.equal(handled, false);
    assert.deepEqual(unhandled.replies, [{
      content: "このサーバーでは利用できません。",
      flags: MessageFlags.Ephemeral,
    }]);

    const alreadyReplied = createFakeComponentInteraction("outside:1", {
      guildId: "other-guild",
      replied: true,
    });
    assert.equal(await componentCase.dispatch(registry, alreadyReplied.interaction), true);
    assert.equal(handled, false);
    assert.deepEqual(alreadyReplied.replies, []);

    const alreadyDeferred = createFakeComponentInteraction("outside:1", {
      guildId: "other-guild",
      deferred: true,
    });
    assert.equal(await componentCase.dispatch(registry, alreadyDeferred.interaction), true);
    assert.equal(handled, false);
    assert.deepEqual(alreadyDeferred.replies, []);

    const warnings = parseLogLines(logLines).filter(
      (entry) => entry.msg === "feature component interaction rejected outside target guild",
    );
    assert.equal(warnings.length, 3);
  });

  test(`${componentCase.kind} route accepts interactions outside the target guild when allowOutsideTargetGuild is true`, async () => {
    const { deps, logLines } = createDeps();
    let handled = false;
    const registry = createFeatureRegistry([
      createModule("outside", {
        components: [{
          kind: componentCase.kind,
          prefix: "outside:",
          allowOutsideTargetGuild: true,
          async handle() {
            handled = true;
            return true;
          },
        }],
      }),
    ], deps);

    const interaction = createFakeComponentInteraction("outside:1", { guildId: "other-guild" });
    assert.equal(await componentCase.dispatch(registry, interaction.interaction), true);
    assert.equal(handled, true);
    assert.deepEqual(interaction.replies, []);
    assert.equal(logLines.length, 0);
  });
}

test("record stage runs matching routes in parallel, logs failures, continues, and always returns false", async () => {
  const { deps, logLines } = createDeps();
  const started: string[] = [];
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const registry = createFeatureRegistry([
    createModule("recording", {
      messages: [
        {
          name: "slow-record",
          stage: "record",
          async handle() {
            started.push("slow");
            await gate;
          },
        },
        {
          name: "failing-record",
          stage: "record",
          async handle() {
            started.push("failing");
            throw new Error("record failed");
          },
        },
        {
          name: "fast-record",
          stage: "record",
          async handle() {
            started.push("fast");
          },
        },
      ],
    }),
  ], deps);

  const dispatch = registry.dispatchMessageStage("record", fakeMessage());
  await flushAsync();
  assert.deepEqual(started, ["slow", "failing", "fast"]);
  release?.();
  assert.equal(await dispatch, false);

  const errors = parseLogLines(logLines).filter((entry) => entry.msg === "feature message route failed");
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.route, "failing-record");
  assert.equal(errors[0]?.stage, "record");
});

test("moderation and reply stages run routes serially and stop at the first handled route", async () => {
  const { deps } = createDeps();
  const calls: string[] = [];
  const routes: MessageRoute[] = [
    {
      name: "mod-1",
      stage: "moderation",
      async handle() {
        calls.push("mod-1");
        return false;
      },
    },
    {
      name: "mod-2",
      stage: "moderation",
      async handle() {
        calls.push("mod-2");
        return true;
      },
    },
    {
      name: "mod-3",
      stage: "moderation",
      async handle() {
        calls.push("mod-3");
        return true;
      },
    },
    {
      name: "reply-1",
      stage: "reply",
      async handle() {
        calls.push("reply-1");
        return false;
      },
    },
    {
      name: "reply-2",
      stage: "reply",
      async handle() {
        calls.push("reply-2");
        return false;
      },
    },
  ];
  const registry = createFeatureRegistry([
    createModule("messages", { messages: routes }),
  ], deps);

  assert.equal(
    await registry.dispatchMessageStage("moderation", fakeMessage(), { isEdit: false }),
    true,
  );
  assert.equal(await registry.dispatchMessageStage("reply", fakeMessage()), false);
  assert.deepEqual(calls, ["mod-1", "mod-2", "reply-1", "reply-2"]);
});

test("message stage routes ignore messages outside the target guild and bot authors", async () => {
  const { deps } = createDeps();
  const calls: string[] = [];
  const registry = createFeatureRegistry([
    createModule("messages", {
      messages: [
        {
          name: "normal",
          stage: "moderation",
          async handle() {
            calls.push("normal");
            return false;
          },
        },
      ],
    }),
  ], deps);

  await registry.dispatchMessageStage("moderation", fakeMessage(), { isEdit: false });
  assert.deepEqual(calls, ["normal"]);

  calls.length = 0;
  await registry.dispatchMessageStage("moderation", fakeMessage({ guildId: "other-guild" }), { isEdit: false });
  assert.deepEqual(calls, []);

  calls.length = 0;
  await registry.dispatchMessageStage("moderation", fakeMessage({ authorBot: true }), { isEdit: false });
  assert.deepEqual(calls, []);

  calls.length = 0;
  await registry.dispatchMessageStage("moderation", fakeMessage({ guildId: null }), { isEdit: false });
  assert.deepEqual(calls, []);
});

test("record and reply stages ignore messages outside the target guild and bot authors", async () => {
  const { deps } = createDeps();
  const calls: string[] = [];
  const registry = createFeatureRegistry([
    createModule("messages", {
      messages: [
        {
          name: "record-route",
          stage: "record",
          async handle() {
            calls.push("record");
          },
        },
        {
          name: "reply-route",
          stage: "reply",
          async handle() {
            calls.push("reply");
            return false;
          },
        },
      ],
    }),
  ], deps);

  for (const stage of ["record", "reply"] as const) {
    calls.length = 0;
    await registry.dispatchMessageStage(stage, fakeMessage());
    assert.deepEqual(calls, [stage]);

    calls.length = 0;
    await registry.dispatchMessageStage(stage, fakeMessage({ guildId: "other-guild" }));
    assert.deepEqual(calls, []);

    calls.length = 0;
    await registry.dispatchMessageStage(stage, fakeMessage({ authorBot: true }));
    assert.deepEqual(calls, []);

    calls.length = 0;
    await registry.dispatchMessageStage(stage, fakeMessage({ guildId: null }));
    assert.deepEqual(calls, []);
  }
});

test("reply stage propagates route errors to the caller", async () => {
  const { deps } = createDeps();
  const calls: string[] = [];
  const registry = createFeatureRegistry([
    createModule("messages", {
      messages: [
        {
          name: "throwing-reply",
          stage: "reply",
          async handle() {
            calls.push("throwing-reply");
            throw new Error("reply failed");
          },
        },
        {
          name: "after-reply",
          stage: "reply",
          async handle() {
            calls.push("after-reply");
            return false;
          },
        },
      ],
    }),
  ], deps);

  await assert.rejects(
    () => registry.dispatchMessageStage("reply", fakeMessage()),
    /reply failed/,
  );
  assert.deepEqual(calls, ["throwing-reply"]);
});

test("runOnReady runs modules in order via runStep and leaves job startup to startJobs", async () => {
  const { deps } = createDeps();
  const calls: string[] = [];
  const intervals: Array<{ callback: () => void }> = [];
  const handles: NodeJS.Timeout[] = [];
  const options: FeatureRegistryOptions = {
    setInterval(callback) {
      const handle = createTimerHandle();
      handles.push(handle);
      intervals.push({ callback });
      return handle;
    },
    clearInterval(handle) {
      globalThis.clearTimeout(handle);
    },
  };
  const job: ScheduledJob = {
    name: "ready-job",
    intervalMs: 1_000,
    runOnStart: true,
    async run() {
      calls.push("job");
    },
  };
  const registry = createFeatureRegistry([
    {
      name: "first",
      create() {
        return {
          async onReady() {
            calls.push("first:ready");
          },
          jobs: [job],
        };
      },
    },
    createModule("second", {
      async onReady() {
        calls.push("second:ready");
      },
    }),
  ], deps, options);

  await registry.runOnReady(async (_moduleName, task) => {
    await task();
  });
  assert.deepEqual(calls, ["first:ready", "second:ready"]);
  assert.equal(intervals.length, 0);

  registry.startJobs();
  assert.deepEqual(calls, ["first:ready", "second:ready", "job"]);
  assert.equal(intervals.length, 1);

  await registry.stop();
  for (const handle of handles) {
    globalThis.clearTimeout(handle);
  }
});

test("runOnReady delegates each module step to runStep and lets it capture failures", async () => {
  const { deps, logLines } = createDeps();
  const steps: string[] = [];
  const failures: string[] = [];
  const registry = createFeatureRegistry([
    createModule("first", {
      async onReady() {
        throw new Error("ready failed");
      },
    }),
    createModule("second", {
      async onReady() {},
    }),
  ], deps);

  await registry.runOnReady(async (moduleName, task) => {
    steps.push(moduleName);
    try {
      await task();
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
    }
  });

  assert.deepEqual(steps, ["first", "second"]);
  assert.deepEqual(failures, ["ready failed"]);
  assert.equal(logLines.length, 0);
});

test("stop waits for in-progress onReady before stopping modules and skips later modules", async () => {
  const { deps } = createDeps();
  const calls: string[] = [];
  let releaseFirst: (() => void) | undefined;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const registry = createFeatureRegistry([
    createModule("first", {
      async onReady() {
        await firstGate;
        calls.push("first:ready-done");
      },
      async stop() {
        calls.push("first:stop");
      },
    }),
    createModule("second", {
      async onReady() {
        calls.push("second:ready");
      },
    }),
  ], deps);

  const readyPromise = registry.runOnReady(async (_moduleName, task) => {
    await task();
  });
  await flushAsync();
  const stopPromise = registry.stop();
  await flushAsync();
  assert.deepEqual(calls, []);

  releaseFirst?.();
  await readyPromise;
  await stopPromise;
  assert.deepEqual(calls, ["first:ready-done", "first:stop"]);
});

test("startJobs does not start jobs while stop is waiting for in-progress onReady", async () => {
  const { deps } = createDeps();
  const calls: string[] = [];
  const intervals: Array<{ callback: () => void }> = [];
  const handles: NodeJS.Timeout[] = [];
  let releaseFirst: (() => void) | undefined;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const registry = createFeatureRegistry([
    createModule("first", {
      async onReady() {
        await firstGate;
        calls.push("first:ready-done");
      },
    }),
    createModule("jobs", {
      jobs: [{
        name: "late-job",
        intervalMs: 1_000,
        runOnStart: true,
        async run() {
          calls.push("job:run");
        },
      }],
    }),
  ], deps, {
    setInterval(callback) {
      const handle = createTimerHandle();
      handles.push(handle);
      intervals.push({ callback });
      return handle;
    },
    clearInterval(handle) {
      globalThis.clearTimeout(handle);
    },
  });

  const readyPromise = registry.runOnReady(async (_moduleName, task) => {
    await task();
  });
  await flushAsync();
  const stopPromise = registry.stop();
  await flushAsync();
  registry.startJobs();
  assert.equal(intervals.length, 0);
  assert.deepEqual(calls, []);

  releaseFirst?.();
  await readyPromise;
  await stopPromise;
  assert.deepEqual(calls, ["first:ready-done"]);
  assert.equal(intervals.length, 0);
  for (const handle of handles) {
    globalThis.clearTimeout(handle);
  }
});

test("stop warns and continues when in-progress onReady exceeds the stop timeout", async () => {
  const { deps, logLines } = createDeps();
  const calls: string[] = [];
  const scheduledTimeouts: Array<{ callback: () => void; delayMs: number; handle: NodeJS.Timeout }> = [];
  const clearedTimeouts: NodeJS.Timeout[] = [];
  let releaseFirst: (() => void) | undefined;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const registry = createFeatureRegistry([
    createModule("first", {
      async onReady() {
        await firstGate;
      },
      async stop() {
        calls.push("first:stop");
      },
    }),
    createModule("second", {
      async onReady() {
        calls.push("second:ready");
      },
    }),
  ], deps, {
    stopTimeoutMs: 500,
    setTimeout(callback, delayMs) {
      const handle = createTimerHandle();
      scheduledTimeouts.push({ callback, delayMs, handle });
      return handle;
    },
    clearTimeout(handle) {
      clearedTimeouts.push(handle);
      globalThis.clearTimeout(handle);
    },
  });

  const readyPromise = registry.runOnReady(async (_moduleName, task) => {
    await task();
  });
  await flushAsync();
  const stopPromise = registry.stop();
  await flushAsync();
  assert.equal(scheduledTimeouts.length, 1);
  assert.equal(scheduledTimeouts[0]?.delayMs, 500);

  scheduledTimeouts[0]?.callback();
  await stopPromise;
  assert.deepEqual(calls, ["first:stop"]);
  assert.deepEqual(clearedTimeouts, [scheduledTimeouts[0]?.handle]);
  const warnings = parseLogLines(logLines).filter(
    (entry) => entry.msg === "feature modules did not finish onReady before stop timeout",
  );
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.timeoutMs, 500);

  releaseFirst?.();
  await readyPromise;
  assert.deepEqual(calls, ["first:stop"]);
});

test("stop waits for the scheduler to finish running jobs before stopping modules", async () => {
  const { deps } = createDeps();
  const calls: string[] = [];
  let releaseJob: (() => void) | undefined;
  const jobGate = new Promise<void>((resolve) => {
    releaseJob = resolve;
  });
  const handles: NodeJS.Timeout[] = [];
  const registry = createFeatureRegistry([
    createModule("first", {
      async stop() {
        calls.push("module:stop");
      },
      jobs: [{
        name: "running-job",
        intervalMs: 1_000,
        runOnStart: true,
        async run() {
          calls.push("job:start");
          await jobGate;
          calls.push("job:done");
        },
      }],
    }),
  ], deps, {
    setInterval() {
      const handle = createTimerHandle();
      handles.push(handle);
      return handle;
    },
    clearInterval(handle) {
      globalThis.clearTimeout(handle);
    },
  });

  registry.startJobs();
  await flushAsync();
  assert.deepEqual(calls, ["job:start"]);

  let stopResolved = false;
  const stopPromise = registry.stop().then(() => {
    stopResolved = true;
  });
  await flushAsync();
  assert.equal(stopResolved, false);
  assert.deepEqual(calls, ["job:start"]);

  releaseJob?.();
  await stopPromise;
  assert.equal(stopResolved, true);
  assert.deepEqual(calls, ["job:start", "job:done", "module:stop"]);
  for (const handle of handles) {
    globalThis.clearTimeout(handle);
  }
});

test("registry passes stopTimeoutMs to the scheduler and stops waiting for running jobs after the timeout", async () => {
  const { deps, logLines } = createDeps();
  const scheduledTimeouts: Array<{ callback: () => void; delayMs: number; handle: NodeJS.Timeout }> = [];
  const clearedTimeouts: NodeJS.Timeout[] = [];
  const handles: NodeJS.Timeout[] = [];
  let releaseJob: (() => void) | undefined;
  const jobGate = new Promise<void>((resolve) => {
    releaseJob = resolve;
  });
  const registry = createFeatureRegistry([
    createModule("jobs", {
      jobs: [{
        name: "timed-job",
        intervalMs: 1_000,
        runOnStart: true,
        async run() {
          await jobGate;
        },
      }],
    }),
  ], deps, {
    stopTimeoutMs: 400,
    setInterval() {
      const handle = createTimerHandle();
      handles.push(handle);
      return handle;
    },
    clearInterval(handle) {
      globalThis.clearTimeout(handle);
    },
    setTimeout(callback, delayMs) {
      const handle = createTimerHandle();
      scheduledTimeouts.push({ callback, delayMs, handle });
      return handle;
    },
    clearTimeout(handle) {
      clearedTimeouts.push(handle);
      globalThis.clearTimeout(handle);
    },
  });

  registry.startJobs();
  await flushAsync();
  let stopResolved = false;
  const stopPromise = registry.stop().then(() => {
    stopResolved = true;
  });
  await flushAsync();
  assert.equal(stopResolved, false);
  assert.equal(scheduledTimeouts.length, 1);
  assert.equal(scheduledTimeouts[0]?.delayMs, 400);

  scheduledTimeouts[0]?.callback();
  await stopPromise;
  assert.equal(stopResolved, true);
  assert.equal(clearedTimeouts.includes(scheduledTimeouts[0]?.handle), true);
  const warnings = parseLogLines(logLines).filter(
    (entry) => entry.msg === "scheduled jobs did not finish before stop timeout",
  );
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.timeoutMs, 400);

  releaseJob?.();
  await flushAsync();
  for (const handle of handles) {
    globalThis.clearTimeout(handle);
  }
});

test("stop stops the scheduler and all modules once, continues after failures, and prevents later scheduler start", async () => {
  const { deps, logLines } = createDeps();
  const calls: string[] = [];
  const intervals: Array<{ callback: () => void }> = [];
  const clearedIntervals: NodeJS.Timeout[] = [];
  const handles: NodeJS.Timeout[] = [];
  const options: FeatureRegistryOptions = {
    setInterval(callback) {
      const handle = createTimerHandle();
      handles.push(handle);
      intervals.push({ callback });
      return handle;
    },
    clearInterval(handle) {
      clearedIntervals.push(handle);
      globalThis.clearTimeout(handle);
    },
  };
  const registry = createFeatureRegistry([
    {
      name: "first",
      create() {
        return {
          async stop() {
            calls.push("first:stop");
            throw new Error("stop failed");
          },
          jobs: [{
            name: "job",
            intervalMs: 1_000,
            async run() {},
          }],
        };
      },
    },
    createModule("second", {
      async stop() {
        calls.push("second:stop");
      },
    }),
  ], deps, options);

  await registry.runOnReady(async (_moduleName, task) => {
    await task();
  });
  assert.equal(intervals.length, 0);
  registry.startJobs();
  assert.equal(intervals.length, 1);

  await registry.stop();
  await registry.stop();
  assert.deepEqual(calls, ["first:stop", "second:stop"]);
  assert.equal(clearedIntervals.length, 1);

  const errors = parseLogLines(logLines).filter((entry) => entry.msg === "feature module stop failed");
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.module, "first");

  const delayedIntervals: Array<{ callback: () => void }> = [];
  const stoppedRegistry = createFeatureRegistry([
    createModule("late", {
      jobs: [{
        name: "late-job",
        intervalMs: 1_000,
        async run() {},
      }],
    }),
  ], deps, {
    setInterval(callback) {
      const handle = createTimerHandle();
      handles.push(handle);
      delayedIntervals.push({ callback });
      return handle;
    },
    clearInterval(handle) {
      globalThis.clearTimeout(handle);
    },
  });
  await stoppedRegistry.stop();
  stoppedRegistry.startJobs();
  await stoppedRegistry.runOnReady(async (_moduleName, task) => {
    await task();
  });
  assert.equal(delayedIntervals.length, 0);

  for (const handle of handles) {
    globalThis.clearTimeout(handle);
  }
});

test("moderation stage logs a failed route, continues, and rethrows the first error", async () => {
  const { deps, logLines } = createDeps();
  const calls: string[] = [];
  const registry = createFeatureRegistry([
    createModule("messages", {
      messages: [
        {
          name: "throwing-moderation",
          stage: "moderation",
          async handle(_message, context) {
            calls.push(`throwing:${context.isEdit}`);
            throw new Error("moderation failed");
          },
        },
        {
          name: "after-moderation",
          stage: "moderation",
          async handle(_message, context) {
            calls.push(`after:${context.isEdit}`);
            return false;
          },
        },
      ],
    }),
  ], deps);

  await assert.rejects(
    () => registry.dispatchMessageStage("moderation", fakeMessage(), { isEdit: true }),
    /moderation failed/,
  );
  assert.deepEqual(calls, ["throwing:true", "after:true"]);

  const errors = parseLogLines(logLines).filter((entry) => entry.msg === "feature message route failed");
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.route, "throwing-moderation");
  assert.equal(errors[0]?.stage, "moderation");
});

test("moderation stage returns true without throwing when a later route handles the message after an error", async () => {
  const { deps, logLines } = createDeps();
  const calls: string[] = [];
  const registry = createFeatureRegistry([
    createModule("messages", {
      messages: [
        {
          name: "throwing-moderation",
          stage: "moderation",
          async handle() {
            calls.push("throwing");
            throw new Error("moderation failed");
          },
        },
        {
          name: "handling-moderation",
          stage: "moderation",
          async handle() {
            calls.push("handling");
            return true;
          },
        },
      ],
    }),
  ], deps);

  assert.equal(
    await registry.dispatchMessageStage("moderation", fakeMessage(), { isEdit: false }),
    true,
  );
  assert.deepEqual(calls, ["throwing", "handling"]);

  const errors = parseLogLines(logLines).filter((entry) => entry.msg === "feature message route failed");
  assert.equal(errors.length, 1);
});

test("moderation stage rethrows the first error when multiple routes fail", async () => {
  const { deps, logLines } = createDeps();
  const calls: string[] = [];
  const firstError = new Error("first moderation failed");
  const secondError = new Error("second moderation failed");
  const registry = createFeatureRegistry([
    createModule("messages", {
      messages: [
        {
          name: "first-moderation",
          stage: "moderation",
          async handle() {
            calls.push("first");
            throw firstError;
          },
        },
        {
          name: "second-moderation",
          stage: "moderation",
          async handle() {
            calls.push("second");
            throw secondError;
          },
        },
        {
          name: "after-moderation",
          stage: "moderation",
          async handle() {
            calls.push("after");
            return false;
          },
        },
      ],
    }),
  ], deps);

  await assert.rejects(
    () => registry.dispatchMessageStage("moderation", fakeMessage(), { isEdit: false }),
    (err: unknown) => {
      assert.equal(err, firstError);
      return true;
    },
  );
  assert.deepEqual(calls, ["first", "second", "after"]);

  const errors = parseLogLines(logLines).filter((entry) => entry.msg === "feature message route failed");
  assert.equal(errors.length, 2);
});

test("runOnReady and stop call module methods with the handlers object as this", async () => {
  const { deps } = createDeps();
  const calls: string[] = [];
  class BoundHandlers implements FeatureHandlers {
    private readonly label = "bound";

    async onReady(): Promise<void> {
      calls.push(`ready:${this.label}`);
    }

    async stop(): Promise<void> {
      calls.push(`stop:${this.label}`);
    }
  }

  const registry = createFeatureRegistry([
    {
      name: "bound-module",
      create() {
        return new BoundHandlers();
      },
    },
  ], deps);

  await registry.runOnReady(async (_moduleName, task) => {
    await task();
  });
  await registry.stop();

  assert.deepEqual(calls, ["ready:bound", "stop:bound"]);
});
