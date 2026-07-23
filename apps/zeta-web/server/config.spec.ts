import { describe, expect, test } from "vitest";

const requiredEnv = {
  DISCORD_OAUTH_CLIENT_ID: "discord-client",
  DISCORD_OAUTH_CLIENT_SECRET: "discord-secret",
  DISCORD_TOKEN: "discord-token",
  GUILD_ID: "guild-id",
  OWNER_ID: "owner-id",
  ZETA_ACCESS_ROLE_ID: "role-id",
  ZETA_SESSION_SECRET: "12345678901234567890123456789012",
  DATABASE_URL: "postgres://user:password@localhost:5432/l4discord",
  DEEPSEEK_API_KEY: "deepseek-key",
};

describe("parseZetaConfig", () => {
  test("省略可能な設定へ既定値を適用する", async () => {
    const { parseZetaConfig } = await import("./config.js");

    expect(parseZetaConfig(requiredEnv)).toMatchObject({
      host: "127.0.0.1",
      port: 8790,
      publicUrl: "http://localhost:8790",
      uploadDir: "data/production/zeta/uploads",
      postgresSchema: "zeta",
      deepseekApiBase: "https://api.deepseek.com",
      deepseekModelFlash: "deepseek-v4-flash",
      deepseekModelPro: "deepseek-v4-pro",
      debugLocalModelEnabled: false,
      ollamaBaseUrl: "http://127.0.0.1:11434",
      ollamaModel: "sniffyotter-novel-nsfw:q4km",
    });
  });

  test("dev起動時だけloopback Ollama設定を有効にする", async () => {
    const { parseZetaConfig } = await import("./config.js");

    expect(parseZetaConfig({
      ...requiredEnv,
      ZETA_DEV_MODE: "1",
      ZETA_DEBUG_OLLAMA_BASE_URL: "http://localhost:11434",
      ZETA_DEBUG_OLLAMA_MODEL: "sniffyotter-custom",
    })).toMatchObject({
      debugLocalModelEnabled: true,
      ollamaBaseUrl: "http://localhost:11434",
      ollamaModel: "sniffyotter-custom",
    });
  });

  test("productionではdev flagが誤設定されてもローカル本文生成を無効化する", async () => {
    const { parseZetaConfig } = await import("./config.js");

    expect(parseZetaConfig({
      ...requiredEnv,
      NODE_ENV: "production",
      ZETA_DEV_MODE: "1",
    })).toMatchObject({
      debugLocalModelEnabled: false,
    });
  });

  test("Ollama接続先はloopback URL以外を拒否する", async () => {
    const { parseZetaConfig } = await import("./config.js");

    expect(() => parseZetaConfig({
      ...requiredEnv,
      ZETA_DEV_MODE: "1",
      ZETA_DEBUG_OLLAMA_BASE_URL: "https://example.com",
    })).toThrow(/loopback/i);
  });

  test("必須値がない設定を拒否する", async () => {
    const { parseZetaConfig } = await import("./config.js");
    const env = { ...requiredEnv };
    delete (env as Partial<typeof requiredEnv>).DATABASE_URL;

    expect(() => parseZetaConfig(env)).toThrow(/DATABASE_URL/);
  });

  test("32文字未満のセッション秘密鍵を拒否する", async () => {
    const { parseZetaConfig } = await import("./config.js");

    expect(() => parseZetaConfig({
      ...requiredEnv,
      ZETA_SESSION_SECRET: "too-short",
    })).toThrow(/ZETA_SESSION_SECRET/);
  });
});
