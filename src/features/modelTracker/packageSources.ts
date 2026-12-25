import { gunzipSync } from "node:zlib";
import { fetchSourceBytes, fetchSourceJson } from "./fetchSourceJson.js";
import { extractQuotedModelIds } from "./modelIdText.js";
import type { ModelTrackerSource } from "./modelTrackerTypes.js";
import { guessVendorId } from "./modelTrackerVendors.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

// 配布中のパッケージの中身（圧縮ファイル）に書かれたモデル ID を探す情報源。
// ソースの公開や発表より先に、配布物へ新しいモデル名が入ることがある。
type PackageRegistry = "npm" | "pypi";

type PackageGroup = {
  id: string;
  vendor: string;
  label: string;
  packages: readonly { registry: PackageRegistry; name: string }[];
};

type PackageRelease = {
  version: string;
  archiveUrl: string;
};

const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
// 展開後の大きさの上限。超えると gunzipSync が失敗するので、メモリを使い切らない。
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;

const PACKAGE_GROUPS: readonly PackageGroup[] = [
  {
    // claude-code 本体は、起動用の小さなファイルだけになり、処理は OS 別の実行ファイル
    // （圧縮時で約166MB）へ移った。毎回の取得には大きすぎるため、同時に公開され、
    // 同じモデル一覧を JavaScript のまま含む claude-agent-sdk も合わせて読む
    id: "package-claude-code",
    vendor: "anthropic",
    label: "Claude Code の配布パッケージ（npm）",
    packages: [
      { registry: "npm", name: "@anthropic-ai/claude-code" },
      { registry: "npm", name: "@anthropic-ai/claude-agent-sdk" },
    ],
  },
  {
    id: "package-pypi-openai",
    vendor: "openai",
    label: "OpenAI SDK の配布パッケージ（PyPI）",
    packages: [{ registry: "pypi", name: "openai" }],
  },
  {
    id: "package-pypi-anthropic",
    vendor: "anthropic",
    label: "Anthropic SDK の配布パッケージ（PyPI）",
    packages: [{ registry: "pypi", name: "anthropic" }],
  },
];

function packageMetadataUrl(registry: PackageRegistry, name: string): string {
  return registry === "npm"
    ? `https://registry.npmjs.org/${name}/latest`
    : `https://pypi.org/pypi/${name}/json`;
}

/** パッケージの情報から、最新版の番号と、中身（tar.gz）の URL を読む。 */
export function parsePackageRelease(body: unknown, registry: PackageRegistry): PackageRelease {
  let version: unknown;
  let archiveUrl: unknown;
  if (registry === "npm") {
    const metadata = body as { version?: unknown; dist?: { tarball?: unknown } } | null;
    version = metadata?.version;
    archiveUrl = metadata?.dist?.tarball;
  } else {
    const metadata = body as {
      info?: { version?: unknown };
      urls?: { packagetype?: unknown; url?: unknown }[];
    } | null;
    version = metadata?.info?.version;
    // wheel は zip 形式なので、npm と同じ方法で展開できる sdist（tar.gz）を使う
    archiveUrl = metadata?.urls?.find(({ packagetype }) => packagetype === "sdist")?.url;
  }

  if (typeof version !== "string" || typeof archiveUrl !== "string") {
    throw new Error(`${registry} package metadata has no version or archive`);
  }
  return { version, archiveUrl };
}

/**
 * tar.gz の中のファイルから、その会社のモデル ID を取り出す。
 * tar はファイルの中身をそのまま並べた形式なので、ファイルごとに分けず、全体を1つの文章として調べる。
 */
export function extractArchiveModelIds(archive: Buffer, vendor: string): string[] {
  const unpacked = gunzipSync(archive, { maxOutputLength: MAX_UNPACKED_BYTES });
  const modelIds = extractQuotedModelIds(unpacked.toString("latin1"));
  return modelIds.filter((modelId) => guessVendorId(modelId) === vendor);
}

function createPackageSource(group: PackageGroup): ModelTrackerSource {
  // パッケージ名 → 前回調べた版と結果。版が変わるまで、中身を取得し直さない
  const scannedPackages = new Map<string, { version: string; modelIds: string[] }>();

  return {
    id: group.id,
    label: group.label,
    badge: "LEAK",
    stage: "leak",
    isInfrequent: true,
    async fetchModels(signal) {
      const entries: SourceModelEntry[] = [];
      for (const { registry, name } of group.packages) {
        // 最新版の番号を確認する
        const metadataUrl = packageMetadataUrl(registry, name);
        const metadataOptions = { maxResponseBytes: MAX_METADATA_BYTES };
        const metadata = await fetchSourceJson(metadataUrl, metadataOptions, signal);
        const { version, archiveUrl } = parsePackageRelease(metadata, registry);

        // 版が変わったとき（と初回）だけ、中身を取得して調べる
        let scanned = scannedPackages.get(name);
        if (scanned?.version !== version) {
          const archiveOptions = { maxResponseBytes: MAX_ARCHIVE_BYTES };
          const archive = await fetchSourceBytes(archiveUrl, archiveOptions, signal);
          const modelIds = extractArchiveModelIds(archive, group.vendor);
          // 切り出した文字列は、展開した最大64MBの文章をメモリに残し続ける。覚える前に複製して切り離す
          scanned = { version, modelIds: structuredClone(modelIds) };
          scannedPackages.set(name, scanned);
        }

        const pageUrl = registry === "npm"
          ? `https://www.npmjs.com/package/${name}`
          : `https://pypi.org/project/${name}/`;
        for (const modelId of scanned.modelIds) {
          entries.push({ vendor: group.vendor, modelId, name: null, url: pageUrl });
        }
      }
      return toTrackedModels(group.label, entries);
    },
  };
}

/** 前回調べた版を覚える情報源なので、起動ごとに1組作る。 */
export function createPackageSources(): ModelTrackerSource[] {
  return PACKAGE_GROUPS.map(createPackageSource);
}
