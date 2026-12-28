import type { CoreDeps } from "../../core/deps.js";
import { getGuildSettingsData, updateGuildSettingsData } from "../../core/guildSettings.js";

export async function getAiThinkingEnabled(
  ctx: Pick<CoreDeps, "config" | "db">,
  guildId: string,
  userId: string,
): Promise<boolean> {
  const settings = await getGuildSettingsData(ctx.db, guildId);
  const userValue = settings.ai_thinking_enabled_by_user?.[userId];
  if (typeof userValue === "boolean") {
    return userValue;
  }
  return typeof settings.ai_thinking_enabled === "boolean"
    ? settings.ai_thinking_enabled
    : ctx.config.DEEPSEEK_THINKING_ENABLED;
}

export async function setAiThinkingEnabled(
  ctx: Pick<CoreDeps, "db">,
  guildId: string,
  userId: string,
  enabled: boolean,
): Promise<void> {
  await updateGuildSettingsData(ctx.db, guildId, (current) => ({
    ai_thinking_enabled_by_user: {
      ...(current.ai_thinking_enabled_by_user ?? {}),
      [userId]: enabled,
    },
  }));
}
