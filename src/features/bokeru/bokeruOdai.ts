import type { Stats } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { z } from "zod";

export const BOKERU_ODAI_PATH = resolve(process.cwd(), "Bokete.json");
export const BOKERU_IMAGE_DIR = resolve(process.cwd(), "oogiri-images");

const LOCAL_IMAGE_ID_PREFIX = "img:";
const MAX_ODAI_ID_LENGTH = 128;
const LOCAL_IMAGE_MIME_TYPES: Readonly<Record<string, { mimeType: string; ext: string }>> = {
  ".jpg": { mimeType: "image/jpeg", ext: "jpg" },
  ".jpeg": { mimeType: "image/jpeg", ext: "jpg" },
  ".png": { mimeType: "image/png", ext: "png" },
  ".gif": { mimeType: "image/gif", ext: "gif" },
  ".webp": { mimeType: "image/webp", ext: "webp" },
};

const odaiIdSchema = z.string().trim().min(1).max(MAX_ODAI_ID_LENGTH);

const textOdaiSchema = z.object({
  id: odaiIdSchema,
  type: z.literal("text"),
  text: z.string().trim().min(1).max(1_000),
});

const imageUrlOdaiSchema = z.object({
  id: odaiIdSchema,
  type: z.literal("image"),
  imageUrl: z.string().url().startsWith("https://"),
});

const localImageOdaiSchema = z.object({
  id: odaiIdSchema,
  type: z.literal("image"),
  imagePath: z.string().trim().min(1).max(255),
});

const odaiSchema = z.union([textOdaiSchema, imageUrlOdaiSchema, localImageOdaiSchema]);

export type BokeruOdai = z.infer<typeof odaiSchema>;
export type BokeruLocalImageOdai = z.infer<typeof localImageOdaiSchema>;

export type BokeruLocalImageFile = {
  buffer: Buffer;
  mimeType: string;
  attachmentName: string;
};

type BokeruOdaiFileCacheEntry = {
  signature: string;
  odaiList: readonly BokeruOdai[];
  idSet: ReadonlySet<string>;
};

const bokeruOdaiFileCache = new Map<string, BokeruOdaiFileCacheEntry>();

function buildFileSignature(fileStat: Stats): string {
  return `${fileStat.mtimeMs}:${fileStat.ctimeMs}:${fileStat.size}`;
}

function assertUniqueOdaiIds(list: readonly BokeruOdai[]): void {
  const ids = new Set<string>();
  for (const odai of list) {
    if (ids.has(odai.id)) {
      throw new Error(`Bokete.json に重複した id があります: ${odai.id}`);
    }
    ids.add(odai.id);
  }
}

export function isLocalImageOdai(odai: BokeruOdai): odai is BokeruLocalImageOdai {
  return odai.type === "image" && "imagePath" in odai;
}

export async function readBokeruLocalImage(
  imagePath: string,
  imageDir = BOKERU_IMAGE_DIR,
): Promise<BokeruLocalImageFile> {
  // パストラバーサルを防ぎ、許可した拡張子だけを読む
  if (basename(imagePath) !== imagePath) {
    throw new Error(`不正な画像パスです: ${imagePath}`);
  }
  const meta = LOCAL_IMAGE_MIME_TYPES[extname(imagePath).toLowerCase()];
  if (!meta) {
    throw new Error(`未対応の画像拡張子です: ${imagePath}`);
  }

  // 画像バイナリを読み込んで添付名・MIME 型と返す
  const buffer = await readFile(resolve(imageDir, imagePath));
  return {
    buffer,
    mimeType: meta.mimeType,
    attachmentName: `odai.${meta.ext}`,
  };
}

export function parseBokeruOdaiList(value: unknown): BokeruOdai[] {
  const list = z.array(odaiSchema).min(1).parse(value);
  assertUniqueOdaiIds(list);
  return list;
}

export async function loadLocalBokeruImageOdaiList(
  imageDir = BOKERU_IMAGE_DIR,
): Promise<BokeruLocalImageOdai[]> {
  // 画像フォルダが無い場合は空配列を返し、文章お題だけで継続できるようにする
  let entries;
  try {
    entries = await readdir(imageDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }

  // 対応拡張子かつ ID 上限内の画像だけをファイル名昇順でお題化する
  return entries
    .filter((entry) => {
      if (!entry.isFile()) {
        return false;
      }
      if (!LOCAL_IMAGE_MIME_TYPES[extname(entry.name).toLowerCase()]) {
        return false;
      }
      return LOCAL_IMAGE_ID_PREFIX.length + entry.name.length <= MAX_ODAI_ID_LENGTH;
    })
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b))
    .map((filename) => ({
      id: `${LOCAL_IMAGE_ID_PREFIX}${filename}`,
      type: "image" as const,
      imagePath: filename,
    }));
}

function parseBokeruOdaiFileJson(rawJson: string): BokeruOdai[] {
  const parsedJson = JSON.parse(rawJson) as unknown;
  if (!Array.isArray(parsedJson)) {
    return parseBokeruOdaiList(parsedJson);
  }

  // 配列はローカル画像と統合する前に、お題の形と id の重複だけを検証する
  const odaiList = z.array(odaiSchema).parse(parsedJson);
  assertUniqueOdaiIds(odaiList);
  return odaiList;
}

async function loadCachedBokeruOdaiFile(path: string): Promise<BokeruOdaiFileCacheEntry> {
  // ファイルのメタデータを確認し、消えていればキャッシュを破棄してエラーにする
  let fileStat: Stats;
  try {
    fileStat = await stat(path);
  } catch (error) {
    bokeruOdaiFileCache.delete(path);
    throw error;
  }

  // 前回と同じメタデータなら、パース・検証済みのお題を返す
  const signature = buildFileSignature(fileStat);
  const cached = bokeruOdaiFileCache.get(path);
  if (cached && cached.signature === signature) {
    return cached;
  }

  // メタデータが変わっていれば読み直し、パースと検証をやり直す
  bokeruOdaiFileCache.delete(path);
  const rawJson = await readFile(path, "utf8");
  const odaiList = parseBokeruOdaiFileJson(rawJson);
  const entry: BokeruOdaiFileCacheEntry = {
    signature,
    odaiList,
    idSet: new Set(odaiList.map((odai) => odai.id)),
  };
  bokeruOdaiFileCache.set(path, entry);
  return entry;
}

export async function loadBokeruOdaiList(
  path = BOKERU_ODAI_PATH,
  imageDir = BOKERU_IMAGE_DIR,
): Promise<BokeruOdai[]> {
  // 文章お題は stat 署名付きキャッシュから、ローカル画像お題は毎回読み込んで統合する
  const [cachedFile, localImages] = await Promise.all([
    loadCachedBokeruOdaiFile(path),
    loadLocalBokeruImageOdaiList(imageDir),
  ]);
  const combined = [...cachedFile.odaiList, ...localImages];
  if (combined.length === 0) {
    return parseBokeruOdaiList(combined);
  }

  // ローカル画像の id が Bokete.json 側と重複していないか確認する
  for (const localImage of localImages) {
    if (cachedFile.idSet.has(localImage.id)) {
      throw new Error(`Bokete.json に重複した id があります: ${localImage.id}`);
    }
  }
  return combined;
}

// 文章と画像を50%ずつ抽選し、選ばれた種別の中で出題回数が最少のお題からランダムに選ぶ。
// 各種別とも全題出し終えると自然に次の周回へ移る。
export function pickBokeruOdai(
  list: readonly BokeruOdai[],
  usage: ReadonlyMap<string, number>,
  random: () => number = Math.random,
): BokeruOdai {
  // 種別ごとにプールを分け、両方あるときは50%ずつ選ぶ
  const textList = list.filter((odai) => odai.type === "text");
  const imageList = list.filter((odai) => odai.type === "image");
  let pool: readonly BokeruOdai[];
  if (textList.length > 0 && imageList.length > 0) {
    pool = random() < 0.5 ? textList : imageList;
  } else if (textList.length > 0) {
    pool = textList;
  } else {
    pool = imageList;
  }

  // 選んだ種別の中で出題回数が最少のお題を候補にする
  const min = Math.min(...pool.map((odai) => usage.get(odai.id) ?? 0));
  const candidates = pool.filter((odai) => (usage.get(odai.id) ?? 0) === min);
  return candidates[Math.floor(random() * candidates.length)]!;
}
