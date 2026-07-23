import { z } from "zod";

const emptyToUndefined = (value: unknown) => value === "" ? undefined : value;
const optionalString = <TSchema extends z.ZodType<string>>(schema: TSchema) =>
  z.preprocess(emptyToUndefined, schema.optional());
const requiredString = (name: string) => z.string({
  required_error: `${name} is required`,
}).min(1, `${name} is required`);
const loopbackUrl = z.string().url().refine((value) => {
  const hostname = new URL(value).hostname.toLowerCase();
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}, "ZETA_DEBUG_OLLAMA_BASE_URL must be a loopback URL");

const envSchema = z.object({
  NODE_ENV: optionalString(z.string().min(1)).default("development"),
  ZETA_HOST: optionalString(z.string().min(1)).default("127.0.0.1"),
  ZETA_PORT: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(65_535).default(8790),
  ),
  ZETA_PUBLIC_URL: optionalString(z.string().url()).default("http://localhost:8790"),
  DISCORD_OAUTH_CLIENT_ID: requiredString("DISCORD_OAUTH_CLIENT_ID"),
  DISCORD_OAUTH_CLIENT_SECRET: requiredString("DISCORD_OAUTH_CLIENT_SECRET"),
  DISCORD_TOKEN: requiredString("DISCORD_TOKEN"),
  GUILD_ID: requiredString("GUILD_ID"),
  OWNER_ID: requiredString("OWNER_ID"),
  ZETA_ACCESS_ROLE_ID: requiredString("ZETA_ACCESS_ROLE_ID"),
  ZETA_SESSION_SECRET: requiredString("ZETA_SESSION_SECRET")
    .min(32, "ZETA_SESSION_SECRET must be at least 32 characters"),
  ZETA_UPLOAD_DIR: optionalString(z.string().min(1))
    .default("data/production/zeta/uploads"),
  DATABASE_URL: requiredString("DATABASE_URL"),
  POSTGRES_ZETA_SCHEMA: optionalString(
    z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "POSTGRES_ZETA_SCHEMA must be a PostgreSQL identifier"),
  ).default("zeta"),
  DEEPSEEK_API_KEY: requiredString("DEEPSEEK_API_KEY"),
  DEEPSEEK_API_BASE: optionalString(z.string().url()).default("https://api.deepseek.com"),
  DEEPSEEK_MODEL_FLASH: optionalString(z.string().min(1)).default("deepseek-v4-flash"),
  DEEPSEEK_MODEL_PRO: optionalString(z.string().min(1)).default("deepseek-v4-pro"),
  ZETA_DEV_MODE: z.preprocess(emptyToUndefined, z.enum(["0", "1"]).default("0")),
  ZETA_DEBUG_OLLAMA_BASE_URL: optionalString(loopbackUrl).default("http://127.0.0.1:11434"),
  ZETA_DEBUG_OLLAMA_MODEL: optionalString(z.string().min(1)).default("sniffyotter-novel-nsfw:q4km"),
});

export interface ZetaConfig {
  host: string;
  port: number;
  publicUrl: string;
  discordOauthClientId: string;
  discordOauthClientSecret: string;
  discordToken: string;
  guildId: string;
  ownerId: string;
  accessRoleId: string;
  sessionSecret: string;
  uploadDir: string;
  databaseUrl: string;
  postgresSchema: string;
  deepseekApiKey: string;
  deepseekApiBase: string;
  deepseekModelFlash: string;
  deepseekModelPro: string;
  debugLocalModelEnabled: boolean;
  ollamaBaseUrl: string;
  ollamaModel: string;
}

export function parseZetaConfig(env: NodeJS.ProcessEnv | Record<string, string | undefined>): ZetaConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid Zeta Web configuration: ${details}`);
  }

  return {
    host: parsed.data.ZETA_HOST,
    port: parsed.data.ZETA_PORT,
    publicUrl: parsed.data.ZETA_PUBLIC_URL,
    discordOauthClientId: parsed.data.DISCORD_OAUTH_CLIENT_ID,
    discordOauthClientSecret: parsed.data.DISCORD_OAUTH_CLIENT_SECRET,
    discordToken: parsed.data.DISCORD_TOKEN,
    guildId: parsed.data.GUILD_ID,
    ownerId: parsed.data.OWNER_ID,
    accessRoleId: parsed.data.ZETA_ACCESS_ROLE_ID,
    sessionSecret: parsed.data.ZETA_SESSION_SECRET,
    uploadDir: parsed.data.ZETA_UPLOAD_DIR,
    databaseUrl: parsed.data.DATABASE_URL,
    postgresSchema: parsed.data.POSTGRES_ZETA_SCHEMA,
    deepseekApiKey: parsed.data.DEEPSEEK_API_KEY,
    deepseekApiBase: parsed.data.DEEPSEEK_API_BASE,
    deepseekModelFlash: parsed.data.DEEPSEEK_MODEL_FLASH,
    deepseekModelPro: parsed.data.DEEPSEEK_MODEL_PRO,
    debugLocalModelEnabled:
      parsed.data.ZETA_DEV_MODE === "1" && parsed.data.NODE_ENV !== "production",
    ollamaBaseUrl: parsed.data.ZETA_DEBUG_OLLAMA_BASE_URL,
    ollamaModel: parsed.data.ZETA_DEBUG_OLLAMA_MODEL,
  };
}

export function loadZetaConfig(): ZetaConfig {
  return parseZetaConfig(process.env);
}
