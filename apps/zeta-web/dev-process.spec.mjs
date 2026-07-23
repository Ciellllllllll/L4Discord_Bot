import { spawnSync } from "node:child_process";
import { describe, expect, test } from "vitest";

describe("Zeta Web dev child process launcher", () => {
  test("npm CLIを現在のNode経由で起動しWindowsのcmd直接spawnを避ける", async () => {
    let module;
    try {
      module = await import("./dev-process.mjs");
    } catch {
      module = {};
    }

    expect(module.buildNpmSpawn).toBeTypeOf("function");
    const npmArgs = ["exec", "--", "tsx", "watch", "server/index.ts"];
    const invocation = module.buildNpmSpawn(npmArgs, {
      execPath: process.execPath,
      npmExecPath: process.env.npm_execpath,
    });
    expect(invocation.command).toBe(process.execPath);
    expect(invocation.args).toEqual([process.env.npm_execpath, ...npmArgs]);

    const versionInvocation = module.buildNpmSpawn(["--version"], {
      execPath: process.execPath,
      npmExecPath: process.env.npm_execpath,
    });
    const child = spawnSync(versionInvocation.command, versionInvocation.args, {
      encoding: "utf8",
      windowsHide: true,
    });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    expect(child.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("npm_execpathがない場合は子process作成前に明示エラーにする", async () => {
    const { buildNpmSpawn } = await import("./dev-process.mjs");
    const previous = process.env.npm_execpath;
    delete process.env.npm_execpath;
    try {
      expect(() => buildNpmSpawn(["--version"])).toThrow(/npm_execpath is unavailable/);
    } finally {
      if (previous === undefined) delete process.env.npm_execpath;
      else process.env.npm_execpath = previous;
    }
  });

  test("watcherの予期しない終了は終了種別に応じた親exit codeへ変換する", async () => {
    const module = await import("./dev-process.mjs");

    expect(module.unexpectedChildExitCode).toBeTypeOf("function");
    expect(module.unexpectedChildExitCode(0, null)).toBeUndefined();
    expect(module.unexpectedChildExitCode(2, null)).toBe(2);
    expect(module.unexpectedChildExitCode(null, "SIGTERM")).toBe(1);
  });

  test("serverだけへルートdotenv pathを渡し明示設定は上書きしない", async () => {
    const module = await import("./dev-process.mjs");

    expect(module.buildZetaDevServerEnvironment).toBeTypeOf("function");
    expect(module.buildZetaDevServerEnvironment(
      { EXISTING: "value" },
      "D:\\repo\\.env",
    )).toEqual({
      EXISTING: "value",
      ZETA_DEV_MODE: "1",
      DOTENV_CONFIG_PATH: "D:\\repo\\.env",
    });
    expect(module.buildZetaDevServerEnvironment(
      { DOTENV_CONFIG_PATH: "D:\\private\\zeta.env" },
      "D:\\repo\\.env",
    ).DOTENV_CONFIG_PATH).toBe("D:\\private\\zeta.env");
  });

  test("Vite processへdotenv pathとserver秘密情報を渡さない", async () => {
    const module = await import("./dev-process.mjs");

    expect(module.buildZetaDevClientEnvironment).toBeTypeOf("function");
    expect(module.buildZetaDevClientEnvironment({
      PATH: "bin",
      SAFE_VALUE: "safe",
      DOTENV_CONFIG_PATH: "D:\\repo\\.env",
      ZETA_DEV_MODE: "1",
      DISCORD_TOKEN: "discord-secret",
      DISCORD_OAUTH_CLIENT_SECRET: "oauth-secret",
      ZETA_SESSION_SECRET: "session-secret",
      DATABASE_URL: "postgres-secret",
      DEEPSEEK_API_KEY: "deepseek-secret",
    })).toEqual({
      PATH: "bin",
      SAFE_VALUE: "safe",
    });
  });
});
