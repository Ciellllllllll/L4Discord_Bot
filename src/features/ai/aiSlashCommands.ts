import { ComponentCardBuilder, componentCardsPayload } from "../../core/componentCard.js";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type GuildMember,
} from "discord.js";
import type { SlashCommandInteraction } from "../../core/slashCommandInteraction.js";
import type { AiChatResult, AiProviderRouter } from "./aiProviderRouter.js";
import type { CoreDeps } from "../../core/deps.js";
import { isAdmin } from "../../core/permission.js";
import { checkJapaneseWorkerHealth } from "../japaneseAnalysis/japaneseAnalysisClient.js";
import { AiQueryService, SHOW_PROMPT_APPLY_BUTTON_ID, readAiBasePromptFiles, type AiQueryServiceDeps } from "./aiQueryService.js";
import { AiRequestError } from "./aiRequestError.js";
import { getAiR18Enabled, setAiR18Enabled } from "./aiR18Settings.js";
import { sanitizeAiModelName } from "./modelDisplay.js";
import { AI_PROVIDER_LABELS, type AiProvider } from "./providerTypes.js";
import { QAttachmentError } from "./qAttachment.js";
import { getAiThinkingEnabled, setAiThinkingEnabled } from "./thinkingSettings.js";
import { canUseAi, markAiUse } from "./userCooldown.js";

const Q_COOLDOWN_MS = 15_000;
// 1メッセージの合計4,000文字から、見出しと省略の注記の分を引いた上限。
const SHOW_PROMPT_MAX_CHARS = 3_900;
const Q_FAILED_MESSAGE = "AI への問い合わせに失敗しました。しばらくしてから再度お試しください。";
const inFlightQUsers = new Set<string>();

export async function handleThinkingCommand(
  interaction: SlashCommandInteraction,
  ctx: Pick<CoreDeps, "config" | "db">,
  member: GuildMember | null,
): Promise<void> {
  const target = interaction.options.getUser("user") ?? interaction.user;
  if (target.id !== interaction.user.id && (!member || !isAdmin(member, ctx.config))) {
    await interaction.reply({ content: "権限がありません。", flags: MessageFlags.Ephemeral });
    return;
  }
  const enabled = interaction.options.getBoolean("enabled", true);
  await setAiThinkingEnabled(ctx, interaction.guildId!, target.id, enabled);
  const targetLabel = target.id === interaction.user.id ? "あなた" : `<@${target.id}>`;
  await interaction.reply({
    content: `${targetLabel} のAI Thinkingを ${enabled ? "ON" : "OFF"} にしました。`,
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

export async function handleR18Command(interaction: SlashCommandInteraction, ctx: Pick<CoreDeps, "db">): Promise<void> {
  const enabled = interaction.options.getBoolean("enabled", true);
  await setAiR18Enabled(ctx, interaction.guildId!, interaction.user.id, enabled);
  await interaction.reply({
    content: `R18モードを ${enabled ? "ON" : "OFF"} にしました。`,
    flags: MessageFlags.Ephemeral,
  });
}

// /show_prompt: 本人のプロンプトを、適用ボタン付きで表示する。
// 適用ボタンは表示中の本文をそのまま使うため、本文を見出しと別のテキスト部品に入れる。
export async function handleShowPromptCommand(interaction: SlashCommandInteraction, ctx: AiQueryServiceDeps): Promise<void> {
  const svc = new AiQueryService(ctx);
  const prompt = svc.loadUserPrompt(interaction.user.id, interaction.user.username);
  const card = new ComponentCardBuilder()
    .setTitle("現在の /q プロンプト")
    .addTextDisplays(prompt.slice(0, SHOW_PROMPT_MAX_CHARS) || "プロンプトが空です。");
  if (prompt.length > SHOW_PROMPT_MAX_CHARS) {
    card.setFooter({ text: "プロンプトが長いため一部のみ表示しています。" });
  }
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(SHOW_PROMPT_APPLY_BUTTON_ID)
      .setLabel("このプロンプトをAIに適用する")
      .setStyle(ButtonStyle.Primary),
  );
  await interaction.reply({
    ...componentCardsPayload([card], [row]),
    allowedMentions: { parse: [] },
  });
}

export type HandleQCommandDeps = {
  getAiR18Enabled?: typeof getAiR18Enabled;
  createQueryService?: (ctx: AiQueryServiceDeps) => Pick<AiQueryService, "routeSlashInteraction">;
};

async function sendQFailureReply(
  interaction: SlashCommandInteraction,
  ctx: Pick<CoreDeps, "log">,
  content: string,
  options: { answerSent?: boolean } = {},
): Promise<void> {
  try {
    if (options.answerSent) {
      await interaction.followUp({
        content,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    } else if (interaction.deferred) {
      await interaction.editReply({
        content,
        embeds: [],
        components: [],
        allowedMentions: { parse: [] },
      });
    } else if (interaction.replied) {
      await interaction.followUp({
        content,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    } else {
      await interaction.reply({
        content,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }
  } catch (replyErr) {
    ctx.log.warn({ err: replyErr }, "AI question failure reply failed");
  }
}

export async function handleQCommand(
  interaction: SlashCommandInteraction,
  ctx: AiQueryServiceDeps,
  deps: HandleQCommandDeps = {},
): Promise<void> {
  const raw = interaction.options.getString("text")?.trim() ?? "";
  if (!raw && !interaction.options.getAttachment("attachment")) {
    await interaction.reply({ content: "質問の本文か添付ファイルを指定してください。", flags: MessageFlags.Ephemeral });
    return;
  }
  const userId = interaction.user.id;
  if (inFlightQUsers.has(userId) || !canUseAi(userId, Q_COOLDOWN_MS)) {
    await interaction.reply({ content: "少し待ってから再度お試しください。", flags: MessageFlags.Ephemeral });
    return;
  }
  const resolveR18 = deps.getAiR18Enabled ?? getAiR18Enabled;
  const createQueryService = deps.createQueryService ?? ((c: AiQueryServiceDeps) => new AiQueryService(c));
  inFlightQUsers.add(userId);
  try {
    let r18: boolean;
    try {
      r18 = await resolveR18(ctx, interaction.guildId!, userId);
      await interaction.deferReply(r18 ? { flags: MessageFlags.Ephemeral } : undefined);
    } catch (e) {
      ctx.log.error({ err: e }, "AI question setup failed");
      await sendQFailureReply(interaction, ctx, Q_FAILED_MESSAGE);
      return;
    }
    let answerSent = false;
    const trackedInteraction = new Proxy(interaction, {
      get(target, prop, receiver) {
        if (prop === "editReply") {
          return async (...args: Parameters<SlashCommandInteraction["editReply"]>) => {
            const result = await target.editReply(...args);
            answerSent = true;
            return result;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    try {
      const svc = createQueryService(ctx);
      await svc.routeSlashInteraction(trackedInteraction, {
        r18,
        editProgressReply: (opts) => interaction.editReply(opts),
      });
      markAiUse(userId);
    } catch (e) {
      const isConfigurationError = e instanceof AiRequestError && e.kind === "configuration";
      if (!(e instanceof QAttachmentError)) ctx.log.error({ err: e }, "AI question failed");
      if (!(e instanceof QAttachmentError) && !isConfigurationError) {
        markAiUse(userId);
      }
      const content = e instanceof QAttachmentError
        ? e.message
        : isConfigurationError
          ? "AIプロバイダーの設定が未完了です。管理者に .env のAPIキー設定を確認してください。"
          : Q_FAILED_MESSAGE;
      await sendQFailureReply(interaction, ctx, content, { answerSent });
    }
  } finally {
    inFlightQUsers.delete(userId);
  }
}

// /ping の返信: 選択中の AI の API が応答したかを示す。
// DeepSeek が代わりに答えたときは、選択中の API を NG とし、理由を付ける。
export function buildAiPingReply(
  result: Pick<AiChatResult, "ms" | "provider" | "model" | "fallbackReason">,
  preferredProvider: AiProvider,
  thinking: boolean,
  workerLine: string,
): { content: string; allowedMentions: { parse: [] } } {
  const providerLabel = AI_PROVIDER_LABELS[result.provider];
  const preferredLabel = AI_PROVIDER_LABELS[preferredProvider];
  const apiLine = result.provider === preferredProvider
    ? `選択中のAI API (${preferredLabel}): **OK**`
    : `選択中のAI API (${preferredLabel}): **NG** (${fallbackReasonLabel(result.fallbackReason)}) / `
      + `代わりに${providerLabel}が応答`;
  return {
    content: [
      apiLine,
      `AI応答時間: **${result.ms}** ms / Provider: **${providerLabel}** / Model: **${sanitizeAiModelName(result.model)}** / Thinking: **${thinking ? "ON" : "OFF"}**`,
      workerLine,
    ].join("\n").slice(0, 2000),
    allowedMentions: { parse: [] },
  };
}

export async function handlePingCommand(interaction: SlashCommandInteraction, ctx: Pick<CoreDeps, "config" | "db" | "log"> & { aiRouter: AiProviderRouter }): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const worker = ctx.config.JAPANESE_WORKER_ENABLED
    ? await checkJapaneseWorkerHealth({
      baseUrl: ctx.config.JAPANESE_WORKER_URL,
      timeoutMs: ctx.config.JAPANESE_WORKER_TIMEOUT_MS,
    })
    : null;
  const workerLine = worker === null
    ? "Go worker: **DISABLED**"
    : worker.ok
      ? `Go worker: **OK** (${worker.data.ms} ms / ${ctx.config.JAPANESE_WORKER_URL})`
      : `Go worker: **NG** (${worker.reason} / ${ctx.config.JAPANESE_WORKER_URL})`;

  let preferredLabel = "不明";
  try {
    const { provider } = await ctx.aiRouter.getPreference(interaction.guildId!);
    preferredLabel = AI_PROVIDER_LABELS[provider];
    const { resolved } = readAiBasePromptFiles(ctx.config);
    const thinking = await getAiThinkingEnabled(ctx, interaction.guildId!, interaction.user.id);
    const result = await ctx.aiRouter.chat(
      interaction.guildId!,
      "ping",
      [
        { role: "system", content: resolved },
        { role: "user", content: "ping" },
      ],
      { thinking },
    );
    await interaction.editReply(buildAiPingReply(result, provider, thinking, workerLine));
  } catch (e) {
    ctx.log.error({ err: e }, "AI ping failed");
    await interaction.editReply({
      content: [
        `選択中のAI API (${preferredLabel}): **NG** (応答を得られませんでした。原因はBotのログを確認してください)`,
        "AI応答時間: **計測失敗**",
        workerLine,
      ].join("\n"),
      allowedMentions: { parse: [] },
    });
  }
}

function fallbackReasonLabel(reason: string | undefined): string {
  switch (reason) {
    case "manual_deepseek": return "手動でDeepSeekを選択中";
    case "budget_threshold": return "本日の安全しきい値に到達";
    case "usage_unavailable": return "OpenAI Usage APIを確認できないため安全退避";
    case "openai_unconfigured": return "OpenAI設定が未完了";
    case "openrouter_unconfigured": return "OpenRouter設定が未完了";
    case "openrouter_failed": return "OpenRouter障害による一時退避";
    case "openrouter_budget_threshold": return "OpenRouterの本日分トークン上限に到達";
    case "gemini_unconfigured": return "Gemini設定が未完了";
    case "gemini_rate_limited": return "Geminiの利用上限に到達";
    case "gemini_failed": return "Gemini障害による一時退避";
    case "openai_unauthorized": return "OpenAIのAPIキーが無効か、権限がない";
    case "openai_model_unavailable": return "OpenAIのモデルを利用できない";
    case "openai_429": return "OpenAIの利用上限に到達";
    case "openai_timeout": return "OpenAIの応答が時間切れ";
    default: return reason ? "OpenAI障害による一時退避" : "なし";
  }
}

function openAiPreferenceLabel(preference: "gpt56" | "gpt54_mini"): string {
  return preference === "gpt56" ? "GPT-5.6 Terra" : "GPT-5.4 mini";
}

function effectiveRouteLabel(status: Awaited<ReturnType<AiProviderRouter["getStatus"]>>): string {
  if (status.effectiveProvider === "deepseek") return "DeepSeek";
  if (status.effectiveProvider === "openrouter" || status.effectiveProvider === "gemini") {
    const label = AI_PROVIDER_LABELS[status.effectiveProvider];
    return status.effectiveModel ? `${label} (${status.effectiveModel})` : label;
  }
  if (status.effectiveModel === "gpt-5.6-terra") return "GPT-5.6 Terra";
  if (status.effectiveModel === "gpt-5.4-mini-2026-03-17") return "GPT-5.4 mini";
  return status.effectiveModel ? `OpenAI (${status.effectiveModel})` : "OpenAI";
}

export async function handleSwitch(
  interaction: SlashCommandInteraction,
  ctx: Pick<CoreDeps, "config"> & { aiRouter: AiProviderRouter },
  member: GuildMember | null,
): Promise<void> {
  if (!member || !isAdmin(member, ctx.config)) {
    await interaction.reply({ content: "権限がありません。", flags: MessageFlags.Ephemeral });
    return;
  }
  const selection = interaction.options.getString("provider", true);
  if (
    selection !== "openai_gpt56"
    && selection !== "openai_gpt54_mini"
    && selection !== "deepseek"
    && selection !== "openrouter"
    && selection !== "gemini"
  ) {
    await interaction.reply({ content: "プロバイダー指定が不正です。", flags: MessageFlags.Ephemeral });
    return;
  }
  // 未設定のまま保存すると /q が設定エラーになるため、切り替え自体を拒否する。
  if (selection === "openrouter" && !ctx.config.OPENROUTER_API_KEY.trim()) {
    await interaction.reply({
      content: "OPENROUTER_API_KEY が未設定です。.env に設定してから切り替えてください。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (selection === "gemini" && !ctx.config.GEMINI_API_KEY.trim()) {
    await interaction.reply({
      content: "GEMINI_API_KEY が未設定です。.env に設定してから切り替えてください。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  // Discord の応答期限（3秒）を超えないよう、遅くなりうる状態取得の前に受付を返す。
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const current = await ctx.aiRouter.getPreference(interaction.guildId!);
  const preference = selection === "openai_gpt56"
    ? { provider: "openai" as const, openAiModel: "gpt56" as const }
    : selection === "openai_gpt54_mini"
      ? { provider: "openai" as const, openAiModel: "gpt54_mini" as const }
      : { provider: selection as AiProvider, openAiModel: current.openAiModel };
  await ctx.aiRouter.setPreference(interaction.guildId!, preference);
  const status = await ctx.aiRouter.getStatus(interaction.guildId!);
  const preferred = status.preferredProvider === "openai"
    ? openAiPreferenceLabel(status.preferredOpenAiModel)
    : AI_PROVIDER_LABELS[status.preferredProvider];
  const fallbackNote = status.preferredProvider === "openai" && status.preferredOpenAiModel === "gpt56"
    ? "Terra利用不能時: GPT-5.4 miniへ自動退避"
    : status.preferredProvider === "openrouter"
      ? "OpenRouterは /q と翻訳・要約に使用し、その他のAI機能はDeepSeekを使用"
      : status.preferredProvider === "gemini"
        ? "Geminiは /q と翻訳・要約に使用し、その他のAI機能はDeepSeekを使用\n"
          + "無料枠で使う場合、送った文章はGoogleの製品改善に利用されます"
        : null;
  // Gemini の上限は Google 側が管理し、Bot の予算とは更新時刻も異なる。
  const resetNote = status.preferredProvider === "gemini"
    ? "上限到達時: DeepSeekへ自動退避（1日の上限は太平洋時間0時に更新）"
    : `予算退避のUTC復帰時刻: ${status.resetAtUtc}`;
  await interaction.editReply({
    content: [
      `希望: **${preferred}** / 次回実効: **${effectiveRouteLabel(status)}**`,
      fallbackNote,
      `退避理由: ${fallbackReasonLabel(status.fallbackReason)}`,
      resetNote,
    ].filter(Boolean).join("\n"),
  });
}
