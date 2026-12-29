import {
  MessageFlags,
  type ButtonInteraction,
  type ChannelSelectMenuInteraction,
  type Message,
  type ModalSubmitInteraction,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
  type StringSelectMenuInteraction,
} from "discord.js";
import type { AppConfig } from "./config.js";
import type { CoreDeps } from "./deps.js";
import type {
  CommandRoute,
  ComponentRoute,
  FeatureHandlers,
  FeatureModule,
  MessageRoute,
  MessageRouteContext,
  MessageStage,
  ScheduledJob,
} from "./featureModule.js";
import {
  createFeatureScheduler,
  DEFAULT_STOP_TIMEOUT_MS,
  waitForPromiseWithTimeout,
  type FeatureSchedulerTimers,
} from "./featureScheduler.js";

// 機能モジュールの登録一覧から、コマンド・コンポーネント・投稿・定期処理の入口を作る。
// 未登録の入力は false を返し、呼び出し側が移行中の旧分岐へフォールバックできるようにする。

export type FeatureRegistryOptions = FeatureSchedulerTimers & {
  stopTimeoutMs?: number;
};

export type FeatureRegistry = {
  getSlashCommandDefinitions(
    botProfile: AppConfig["BOT_PROFILE"],
  ): RESTPostAPIChatInputApplicationCommandsJSONBody[];
  findCommand(commandName: string): CommandRoute | undefined;
  dispatchButton(interaction: ButtonInteraction): Promise<boolean>;
  dispatchModal(interaction: ModalSubmitInteraction): Promise<boolean>;
  dispatchStringSelect(interaction: StringSelectMenuInteraction): Promise<boolean>;
  dispatchChannelSelect(interaction: ChannelSelectMenuInteraction): Promise<boolean>;
  dispatchMessageStage(stage: "record" | "reply", message: Message): Promise<boolean>;
  dispatchMessageStage(
    stage: "moderation",
    message: Message,
    context: MessageRouteContext,
  ): Promise<boolean>;
  runOnReady(
    runStep: (moduleName: string, task: () => Promise<void>) => Promise<void>,
  ): Promise<void>;
  startJobs(): void;
  stop(): Promise<void>;
};

type CommandProfile = AppConfig["BOT_PROFILE"];
const COMMAND_PROFILES: readonly CommandProfile[] = ["production", "debug"];

type ButtonComponentRoute = Extract<ComponentRoute, { kind: "button" }>;
type ModalComponentRoute = Extract<ComponentRoute, { kind: "modal" }>;
type StringSelectComponentRoute = Extract<ComponentRoute, { kind: "stringSelect" }>;
type ChannelSelectComponentRoute = Extract<ComponentRoute, { kind: "channelSelect" }>;
type ComponentInteraction =
  | ButtonInteraction
  | ModalSubmitInteraction
  | StringSelectMenuInteraction
  | ChannelSelectMenuInteraction;

type CreatedModule<TDeps> = {
  module: FeatureModule<TDeps>;
  handlers: FeatureHandlers;
};

// コマンド定義が関数のときは、指定したプロファイル向けの定義を解決する。
function resolveCommandDefinition(
  definition: CommandRoute["definition"],
  botProfile: CommandProfile,
): RESTPostAPIChatInputApplicationCommandsJSONBody | null {
  return typeof definition === "function" ? definition(botProfile) : definition;
}

// prefix が一致するルートのうち、最も長い prefix のルートを返す。
function findLongestMatch<TRoute extends { prefix: string }>(
  routes: readonly TRoute[],
  customId: string,
): TRoute | undefined {
  let matched: TRoute | undefined;
  for (const route of routes) {
    if (!customId.startsWith(route.prefix)) {
      continue;
    }
    if (matched === undefined || route.prefix.length > matched.prefix.length) {
      matched = route;
    }
  }
  return matched;
}

// 同じ種類のコンポーネントで prefix が重複していないか確かめてから一覧へ加える。
function addComponentRoute<TRoute extends ComponentRoute>(
  routes: TRoute[],
  seenPrefixes: Set<string>,
  component: TRoute,
): void {
  if (seenPrefixes.has(component.prefix)) {
    throw new Error(`コンポーネントの prefix が重複しています: ${component.kind} ${component.prefix}`);
  }
  seenPrefixes.add(component.prefix);
  routes.push(component);
}

// 機能モジュールを組み立て、コマンド・コンポーネント・投稿・定期処理の入口をまとめた登録所を作る。
export function createFeatureRegistry<TDeps extends Pick<CoreDeps, "config" | "log">>(
  modules: readonly FeatureModule<TDeps>[],
  deps: TDeps,
  options: FeatureRegistryOptions = {},
): FeatureRegistry {
  const seenModuleNames = new Set<string>();
  for (const module of modules) {
    if (seenModuleNames.has(module.name)) {
      throw new Error(`機能モジュール名が重複しています: ${module.name}`);
    }
    seenModuleNames.add(module.name);
  }

  const created: CreatedModule<TDeps>[] = modules.map((module) => ({
    module,
    handlers: module.create(deps),
  }));

  const commands: CommandRoute[] = [];
  const buttonRoutes: ButtonComponentRoute[] = [];
  const modalRoutes: ModalComponentRoute[] = [];
  const stringSelectRoutes: StringSelectComponentRoute[] = [];
  const channelSelectRoutes: ChannelSelectComponentRoute[] = [];
  const messages: MessageRoute[] = [];
  const jobs: ScheduledJob[] = [];

  const buttonPrefixes = new Set<string>();
  const modalPrefixes = new Set<string>();
  const stringSelectPrefixes = new Set<string>();
  const channelSelectPrefixes = new Set<string>();

  for (const entry of created) {
    const handlers = entry.handlers;
    if (handlers.commands) {
      commands.push(...handlers.commands);
    }
    if (handlers.messages) {
      messages.push(...handlers.messages);
    }
    if (handlers.jobs) {
      jobs.push(...handlers.jobs);
    }
    for (const component of handlers.components ?? []) {
      if (component.prefix.length === 0) {
        throw new Error(`コンポーネントの prefix が空です (module: ${entry.module.name})`);
      }
      switch (component.kind) {
        case "button":
          addComponentRoute(buttonRoutes, buttonPrefixes, component);
          break;
        case "modal":
          addComponentRoute(modalRoutes, modalPrefixes, component);
          break;
        case "stringSelect":
          addComponentRoute(stringSelectRoutes, stringSelectPrefixes, component);
          break;
        case "channelSelect":
          addComponentRoute(channelSelectRoutes, channelSelectPrefixes, component);
          break;
      }
    }
  }

  const commandNamesByProfile: Record<CommandProfile, Set<string>> = {
    production: new Set<string>(),
    debug: new Set<string>(),
  };
  for (const route of commands) {
    for (const profile of COMMAND_PROFILES) {
      const definition = resolveCommandDefinition(route.definition, profile);
      if (definition === null) {
        continue;
      }
      const names = commandNamesByProfile[profile];
      if (names.has(definition.name)) {
        throw new Error(`スラッシュコマンド名が重複しています: ${definition.name} (profile: ${profile})`);
      }
      names.add(definition.name);
    }
  }

  const currentProfile = deps.config.BOT_PROFILE;
  const commandsByCurrentName = new Map<string, CommandRoute>();
  for (const route of commands) {
    const definition = resolveCommandDefinition(route.definition, currentProfile);
    if (definition !== null) {
      commandsByCurrentName.set(definition.name, route);
    }
  }

  const scheduler = createFeatureScheduler(jobs, { log: deps.log, ...options });

  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  let activeRunOnReady: Promise<void> | undefined;

  const isTargetGuildHumanMessage = (message: Message): boolean =>
    message.guildId === deps.config.GUILD_ID && !message.author.bot;

  // 対象サーバー外の操作は、ルートが許可していなければ警告を残して断る。
  const rejectOutsideTargetGuild = async (
    route: ComponentRoute,
    interaction: ComponentInteraction,
  ): Promise<boolean> => {
    if (route.allowOutsideTargetGuild === true || interaction.guildId === deps.config.GUILD_ID) {
      return false;
    }
    deps.log.warn(
      {
        customId: interaction.customId,
        guildId: interaction.guildId,
        expectedGuildId: deps.config.GUILD_ID,
      },
      "feature component interaction rejected outside target guild",
    );
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({
        content: "このサーバーでは利用できません。",
        flags: MessageFlags.Ephemeral,
      });
    }
    return true;
  };

  // コンポーネント種別ごとのルートを、最長一致・サーバー確認・実行の順に共通処理する。
  const dispatchComponentRoute = async <TRoute extends ComponentRoute>(
    routes: readonly TRoute[],
    interaction: ComponentInteraction,
    handle: (route: TRoute) => Promise<boolean | void>,
  ): Promise<boolean> => {
    const route = findLongestMatch(routes, interaction.customId);
    if (route === undefined) {
      return false;
    }
    if (await rejectOutsideTargetGuild(route, interaction)) {
      return true;
    }
    return (await handle(route)) !== false;
  };

  return {
    getSlashCommandDefinitions(botProfile) {
      const definitions: RESTPostAPIChatInputApplicationCommandsJSONBody[] = [];
      for (const route of commands) {
        const definition = resolveCommandDefinition(route.definition, botProfile);
        if (definition !== null) {
          definitions.push(definition);
        }
      }
      return definitions;
    },
    findCommand(commandName) {
      return commandsByCurrentName.get(commandName);
    },
    async dispatchButton(interaction) {
      return dispatchComponentRoute(
        buttonRoutes,
        interaction,
        (route) => route.handle(interaction),
      );
    },
    async dispatchModal(interaction) {
      return dispatchComponentRoute(
        modalRoutes,
        interaction,
        (route) => route.handle(interaction),
      );
    },
    async dispatchStringSelect(interaction) {
      return dispatchComponentRoute(
        stringSelectRoutes,
        interaction,
        (route) => route.handle(interaction),
      );
    },
    async dispatchChannelSelect(interaction) {
      return dispatchComponentRoute(
        channelSelectRoutes,
        interaction,
        (route) => route.handle(interaction),
      );
    },
    async dispatchMessageStage(
      stage: MessageStage,
      message: Message,
      context?: MessageRouteContext,
    ): Promise<boolean> {
      if (!isTargetGuildHumanMessage(message)) {
        return false;
      }

      if (stage === "record") {
        const recordRoutes = messages.filter((route) => route.stage === "record");
        const outcomes = await Promise.allSettled(
          recordRoutes.map(async (route) => {
            await route.handle(message);
          }),
        );
        for (let index = 0; index < outcomes.length; index += 1) {
          const outcome = outcomes[index];
          if (outcome?.status === "rejected") {
            deps.log.error(
              { err: outcome.reason, route: recordRoutes[index]?.name, stage },
              "feature message route failed",
            );
          }
        }
        return false;
      }

      if (stage === "moderation") {
        const moderationRoutes = messages.filter((route) => route.stage === "moderation");
        let firstError: unknown;
        let hasError = false;
        for (const route of moderationRoutes) {
          try {
            if (await route.handle(message, context!)) {
              return true;
            }
          } catch (err) {
            deps.log.error(
              { err, route: route.name, stage: "moderation" },
              "feature message route failed",
            );
            if (!hasError) {
              hasError = true;
              firstError = err;
            }
          }
        }
        // 検査が例外で終わった投稿を、未検査のまま返信機能へ進めない。
        if (hasError) {
          throw firstError;
        }
        return false;
      }

      const replyRoutes = messages.filter((route) => route.stage === "reply");
      for (const route of replyRoutes) {
        if (await route.handle(message)) {
          return true;
        }
      }
      return false;
    },
    async runOnReady(runStep) {
      const running = (async () => {
        for (const entry of created) {
          if (stopped) {
            return;
          }
          if (!entry.handlers.onReady) {
            continue;
          }
          await runStep(entry.module.name, async () => {
            await entry.handlers.onReady?.();
          });
        }
      })();
      activeRunOnReady = running;
      try {
        await running;
      } finally {
        if (activeRunOnReady === running) {
          activeRunOnReady = undefined;
        }
      }
    },
    startJobs() {
      if (stopped) {
        return;
      }
      scheduler.start();
    },
    stop() {
      if (stopPromise) {
        return stopPromise;
      }
      stopped = true;
      stopPromise = (async () => {
        const onReadyToWait = activeRunOnReady;
        if (onReadyToWait !== undefined) {
          const timeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
          await waitForPromiseWithTimeout(onReadyToWait, timeoutMs, options, () => {
            deps.log.warn(
              { timeoutMs },
              "feature modules did not finish onReady before stop timeout",
            );
          });
        }
        await scheduler.stop();
        for (const entry of created) {
          if (!entry.handlers.stop) {
            continue;
          }
          try {
            await entry.handlers.stop();
          } catch (err) {
            deps.log.error({ err, module: entry.module.name }, "feature module stop failed");
          }
        }
      })();
      return stopPromise;
    },
  };
}
