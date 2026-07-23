import { spawn } from "node:child_process";
import { resolve } from "node:path";
import {
  buildNpmSpawn,
  buildZetaDevClientEnvironment,
  buildZetaDevServerEnvironment,
  unexpectedChildExitCode,
} from "./dev-process.mjs";

function spawnNpm(args, options) {
  const invocation = buildNpmSpawn(args);
  return spawn(invocation.command, invocation.args, {
    ...options,
    windowsHide: true,
  });
}

const children = [
  spawnNpm(["exec", "--", "tsx", "watch", "server/index.ts"], {
    stdio: "inherit",
    env: buildZetaDevServerEnvironment(
      process.env,
      resolve(import.meta.dirname, "../../.env"),
    ),
  }),
  spawnNpm(["exec", "--", "vite", "--config", "client/vite.config.ts"], {
    stdio: "inherit",
    env: buildZetaDevClientEnvironment(process.env),
  }),
];

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    child.kill(signal);
  }
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

for (const child of children) {
  child.once("exit", (code, signal) => {
    if (shuttingDown) return;
    const exitCode = unexpectedChildExitCode(code, signal);
    if (exitCode !== undefined) process.exitCode = exitCode;
    shutdown("SIGTERM");
  });
}
