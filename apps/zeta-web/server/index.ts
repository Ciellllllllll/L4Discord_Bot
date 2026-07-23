import "dotenv/config";
import { resolve } from "node:path";
import { buildZetaApp } from "./app.js";
import { PgAdminStore } from "./adminStore.js";
import { createDiscordApi } from "./auth.js";
import { PgAuthStore } from "./authStore.js";
import { loadZetaConfig } from "./config.js";
import { createZetaPool } from "./db.js";
import { PgContentStore } from "./contentStore.js";
import { PgConversationStore } from "./conversationStore.js";
import { DeepSeekHttpClient } from "./deepseek.js";
import { runZetaMigrations } from "./migrate.js";
import { OllamaAvailability } from "./ollama.js";
import { LocalUploadService } from "./uploads.js";

async function main(): Promise<void> {
  const config = loadZetaConfig();
  const pool = createZetaPool(config);

  try {
    await runZetaMigrations(pool, config.postgresSchema);
    const ollamaAvailability = config.debugLocalModelEnabled
      ? new OllamaAvailability({
        baseUrl: config.ollamaBaseUrl,
        model: config.ollamaModel,
      })
      : null;
    const app = await buildZetaApp({
      readiness: pool,
      logger: true,
      auth: {
        config,
        store: new PgAuthStore(pool, config.postgresSchema),
        discordApi: createDiscordApi(config),
      },
      content: {
        store: new PgContentStore(pool, config.postgresSchema),
        uploadService: new LocalUploadService(config.uploadDir),
      },
      conversation: {
        store: new PgConversationStore(pool, config.postgresSchema),
        deepSeek: new DeepSeekHttpClient({
          apiKey: config.deepseekApiKey,
          baseUrl: config.deepseekApiBase,
        }),
        models: {
          flash: config.deepseekModelFlash,
          pro: config.deepseekModelPro,
        },
        localGeneration: ollamaAvailability
          ? {
            client: new DeepSeekHttpClient({
              apiKey: "ollama",
              baseUrl: `${config.ollamaBaseUrl.replace(/\/+$/, "")}/v1`,
              redirect: "error",
            }),
            model: config.ollamaModel,
            isAvailable: () => ollamaAvailability.isModelAvailable(),
          }
          : undefined,
      },
      admin: {
        store: new PgAdminStore(pool, config.postgresSchema),
      },
      clientDistDir: resolve(import.meta.dirname, "../client"),
    });

    const close = async () => {
      await app.close();
      await pool.end();
    };
    process.once("SIGINT", () => void close());
    process.once("SIGTERM", () => void close());

    await app.listen({
      host: config.host,
      port: config.port,
    });
  } catch (error) {
    await pool.end();
    throw error;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown startup error";
  console.error(`Zeta Web failed to start: ${message}`);
  process.exitCode = 1;
});
