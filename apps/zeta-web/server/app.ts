import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance } from "fastify";
import { registerAuthRoutes, type ZetaAuthOptions } from "./auth.js";
import { registerAdminRoutes, type AdminRouteOptions } from "./admin.js";
import { registerContentRoutes, type ContentRouteOptions } from "./content.js";
import { registerConversationRoutes, type ConversationRouteOptions } from "./conversation.js";

export interface Readiness {
  query(sql: string): Promise<unknown>;
}

interface BuildZetaAppOptions {
  readiness: Readiness;
  logger?: boolean;
  auth?: ZetaAuthOptions;
  content?: ContentRouteOptions;
  conversation?: ConversationRouteOptions;
  admin?: AdminRouteOptions;
  clientDistDir?: string;
}

interface RequestForLog {
  method: string;
  url: string;
  hostname: string;
  ip: string;
}

export function getSafeRequestPath(requestUrl: string): string {
  try {
    return new URL(requestUrl, "http://localhost").pathname;
  } catch {
    return "/";
  }
}

export function serializeRequestForLog(request: RequestForLog) {
  return {
    method: request.method,
    path: getSafeRequestPath(request.url),
    host: request.hostname,
    remoteAddress: request.ip,
  };
}

export async function buildZetaApp(options: BuildZetaAppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger
      ? {
          redact: {
            paths: [
              "req.body",
              "req.headers.authorization",
              "req.headers.cookie",
              "request.body",
              "request.headers.authorization",
              "request.headers.cookie",
            ],
            censor: "[REDACTED]",
          },
          serializers: {
            req: serializeRequestForLog,
          },
        }
      : false,
  });

  await app.register(helmet);
  if (options.auth) {
    await app.register(cookie, { secret: options.auth.config.sessionSecret });
  } else {
    await app.register(cookie);
  }
  await app.register(rateLimit, {
    max: 120,
    timeWindow: "1 minute",
  });
  if (options.content) {
    await app.register(multipart, {
      limits: {
        fileSize: 10 * 1024 * 1024,
        files: 1,
      },
    });
  }
  if (options.clientDistDir) {
    await app.register(fastifyStatic, {
      root: options.clientDistDir,
      wildcard: false,
    });
    app.get("/app", async (_request, reply) => reply.sendFile("index.html"));
    app.get("/app/*", async (_request, reply) => reply.sendFile("index.html"));
  }

  app.get("/health", async () => ({ status: "ok" }));

  app.get("/ready", async (_request, reply) => {
    try {
      await options.readiness.query("SELECT 1");
      return { status: "ready" };
    } catch {
      return reply.code(503).send({ status: "not_ready" });
    }
  });

  if (options.auth) {
    await registerAuthRoutes(app, options.auth);
  }
  if (options.content) {
    await registerContentRoutes(app, options.content);
  }
  if (options.conversation) {
    await registerConversationRoutes(app, options.conversation);
  }
  if (options.admin) {
    await registerAdminRoutes(app, options.admin);
  }

  app.setErrorHandler((error, request, reply) => {
    const statusCode = (
      typeof error === "object"
      && error !== null
      && "statusCode" in error
      && typeof error.statusCode === "number"
    )
      ? error.statusCode
      : 500;
    const errorName = error instanceof Error ? error.name : "Error";

    request.log.error({
      err: error,
      method: request.method,
      path: getSafeRequestPath(request.url),
    }, "Zeta Web request failed");
    void reply.code(statusCode).send({
      error: statusCode < 500
        ? errorName
        : "Internal Server Error",
    });
  });

  return app;
}
