import { readFile } from "node:fs/promises";
import { describe, expect, test } from "vitest";

describe("Zeta Web runtime foundation", () => {
  test("Vite 8が対応するNode範囲を正確に宣言する", async () => {
    const packageJson = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as { engines?: { node?: string } };

    expect(packageJson.engines?.node).toBe("^20.19.0 || >=22.12.0");
  });

  test("Web依存とscriptsをapps/zeta-webへ分離する", async () => {
    const rootPackage = JSON.parse(
      await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
    ) as {
      dependencies?: Record<string, string>;
      engines?: { node?: string };
      scripts?: Record<string, string>;
    };
    const webPackage = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as {
      dependencies?: Record<string, string>;
      engines?: { node?: string };
    };

    expect(rootPackage.dependencies).not.toHaveProperty("fastify");
    expect(rootPackage.dependencies).not.toHaveProperty("react");
    expect(rootPackage.dependencies).not.toHaveProperty("sharp");
    expect(rootPackage.scripts?.["zeta:build"]).toBe(
      "npm --prefix apps/zeta-web run build",
    );
    expect(webPackage.dependencies).toHaveProperty("fastify");
    expect(webPackage.dependencies).toHaveProperty("react");
    expect(webPackage.dependencies).toHaveProperty("sharp");
    expect(webPackage.dependencies).not.toHaveProperty("l4discord-bot");
    expect(rootPackage.engines?.node).toBe(">=20");
    expect(webPackage.engines?.node).toBe("^20.19.0 || >=22.12.0");
  });

  test("rootの標準test・typecheck・buildがZeta Webも検証する", async () => {
    const rootPackage = JSON.parse(
      await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
    ) as { scripts?: Record<string, string> };
    const webPackage = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as { scripts?: Record<string, string> };

    expect(rootPackage.scripts?.test).toContain("npm run zeta:test");
    expect(rootPackage.scripts?.typecheck).toContain("npm run zeta:typecheck");
    expect(rootPackage.scripts?.build).toContain("npm run zeta:build");
    expect(rootPackage.scripts?.["zeta:typecheck"]).toBe(
      "npm --prefix apps/zeta-web run typecheck",
    );
    expect(webPackage.scripts?.typecheck).toBe(
      "tsc -p server/tsconfig.json --noEmit && tsc -p client/tsconfig.json --noEmit",
    );
  });

  test("CIとrelease配備はroot scriptsの前にchild依存をclean installする", async () => {
    const ci = await readFile(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");
    const deploy = await readFile(
      new URL("../../../.github/workflows/deploy-release.yml", import.meta.url),
      "utf8",
    );

    expect(ci).toContain("npm --prefix apps/zeta-web ci");
    expect(deploy).toContain("npm --prefix apps/zeta-web ci");
    expect(ci.indexOf("npm --prefix apps/zeta-web ci")).toBeLessThan(ci.indexOf("npm run typecheck"));
    expect(deploy.indexOf("npm --prefix apps/zeta-web ci")).toBeLessThan(deploy.indexOf("npm run build"));
  });

  test("root lockへWeb専用依存を含めずchild lockを持つ", async () => {
    const rootLock = JSON.parse(
      await readFile(new URL("../../../package-lock.json", import.meta.url), "utf8"),
    ) as {
      packages?: Record<string, { dependencies?: Record<string, string> }>;
    };
    const childLock = JSON.parse(
      await readFile(new URL("../package-lock.json", import.meta.url), "utf8"),
    ) as {
      packages?: Record<string, { dependencies?: Record<string, string> }>;
    };

    expect(rootLock.packages?.[""]?.dependencies).not.toHaveProperty("fastify");
    expect(rootLock.packages?.[""]?.dependencies).not.toHaveProperty("react");
    expect(rootLock.packages?.[""]?.dependencies).not.toHaveProperty("sharp");
    expect(childLock.packages?.[""]?.dependencies).toHaveProperty("fastify");
    expect(childLock.packages?.[""]?.dependencies).toHaveProperty("react");
    expect(childLock.packages?.[""]?.dependencies).toHaveProperty("sharp");
  });

  test("zeta:devはサーバーだけでローカルモデル選択を有効化する", async () => {
    const devScript = await readFile(new URL("../dev.mjs", import.meta.url), "utf8");
    const serverSpawn = devScript.slice(
      devScript.indexOf('spawnNpm(["exec", "--", "tsx"'),
      devScript.indexOf('spawnNpm(["exec", "--", "vite"'),
    );
    const clientSpawn = devScript.slice(
      devScript.indexOf('spawnNpm(["exec", "--", "vite"'),
    );

    expect(serverSpawn).toContain("buildZetaDevServerEnvironment");
    expect(clientSpawn).not.toContain("buildZetaDevServerEnvironment");
    expect(clientSpawn).toContain("buildZetaDevClientEnvironment");
  });
});
