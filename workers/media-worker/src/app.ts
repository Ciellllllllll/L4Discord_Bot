import type { Server } from "node:http";
import { readMediaWorkerConfig, type MediaWorkerConfig } from "./config.js";
import { createMediaServer } from "./server.js";

export type MediaWorkerApp = {
  config: MediaWorkerConfig;
  server: Server;
};

// 環境変数から設定を読み、media worker の HTTP サーバーを組み立てる。
// 起動処理とテストの両方から同じ配線を使えるように export する。
export function createMediaWorkerFromEnv(env: NodeJS.ProcessEnv): MediaWorkerApp {
  const config = readMediaWorkerConfig(env);
  const server = createMediaServer({
    videoDir: config.videoDir,
    allowedPublicOrigins: config.allowedPublicOrigins,
  });
  return { config, server };
}
