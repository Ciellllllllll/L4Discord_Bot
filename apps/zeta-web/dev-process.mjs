export function buildNpmSpawn(
  args,
  {
    execPath = process.execPath,
    npmExecPath = process.env.npm_execpath,
  } = {},
) {
  if (!npmExecPath) {
    throw new Error("npm_execpath is unavailable; start Zeta Web with npm run zeta:dev");
  }
  return {
    command: execPath,
    args: [npmExecPath, ...args],
  };
}

export function unexpectedChildExitCode(code, signal) {
  if (code === 0 && signal === null) return undefined;
  return typeof code === "number" && code !== 0 ? code : 1;
}

export function buildZetaDevServerEnvironment(baseEnvironment, rootDotenvPath) {
  return {
    ...baseEnvironment,
    ZETA_DEV_MODE: "1",
    DOTENV_CONFIG_PATH: baseEnvironment.DOTENV_CONFIG_PATH || rootDotenvPath,
  };
}

export function buildZetaDevClientEnvironment(baseEnvironment) {
  return Object.fromEntries(Object.entries(baseEnvironment).filter(([name]) => (
    name !== "DOTENV_CONFIG_PATH"
    && name !== "GUILD_ID"
    && name !== "OWNER_ID"
    && name !== "DATABASE_URL"
    && !name.startsWith("DISCORD_")
    && !name.startsWith("ZETA_")
    && !name.startsWith("DEEPSEEK_")
    && !name.startsWith("POSTGRES_")
  )));
}
