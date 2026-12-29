import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { countFeatureMigration } from "./report-feature-migration.mjs";

const base = await mkdtemp(join(tmpdir(), "report-feature-migration-spec-"));
const scriptPath = resolve(import.meta.dirname, "report-feature-migration.mjs");

after(async () => {
  await rm(base, { recursive: true, force: true });
});

async function makeSrcTree(name, files) {
  const root = join(base, name);
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = join(root, relativePath);
    await mkdir(join(fullPath, ".."), { recursive: true });
    await writeFile(fullPath, content, "utf8");
  }
  return root;
}

test("countFeatureMigration compares feature directories with imports in bot/features.ts", async () => {
  const root = await makeSrcTree("count", {
    "features/zig/zig.ts": "export const zig = 1;\n",
    "features/ai/ai.ts": "export const ai = 1;\n",
    "features/reminders/reminders.ts": "export const reminders = 1;\n",
    "bot/features.ts": [
      "import { zig } from \"../features/zig/zig.js\";",
      "// import { ai } from \"../features/ai/ai.js\";",
      "export const FEATURE_MODULES = [{ name: \"zig\", create: () => ({}) }];",
      "export { zig };",
      "",
    ].join("\n"),
  });

  assert.deepEqual(countFeatureMigration({ srcRoot: root }), {
    migrated: 1,
    remaining: 2,
    total: 3,
  });
});

test("countFeatureMigration ignores imports inside block comments", async () => {
  const root = await makeSrcTree("block-comment", {
    "features/zig/zig.ts": "export const zig = 1;\n",
    "bot/features.ts": [
      "/* import { zig } from \"../features/zig/zig.js\"; */",
      "export const FEATURE_MODULES = [];",
      "",
    ].join("\n"),
  });

  assert.deepEqual(countFeatureMigration({ srcRoot: root }), {
    migrated: 0,
    remaining: 1,
    total: 1,
  });
});

test("countFeatureMigration returns zeros when the directories or features file are missing", async () => {
  const root = await makeSrcTree("empty", {
    "core/placeholder.ts": "export {};\n",
  });
  assert.deepEqual(countFeatureMigration({ srcRoot: root }), {
    migrated: 0,
    remaining: 0,
    total: 0,
  });
});

test("report-feature-migration.mjs prints the migration summary and exits 0", async () => {
  const root = await makeSrcTree("cli", {
    "features/zig/zig.ts": "export const zig = 1;\n",
    "features/ai/ai.ts": "export const ai = 1;\n",
    "bot/features.ts": "import { zig } from \"../features/zig/zig.js\";\nexport { zig };\n",
  });

  const result = spawnSync(process.execPath, [scriptPath, root], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "feature-migration: registered=1, remaining_dirs=1 (total_dirs=2)");
});
