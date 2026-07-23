import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, test } from "vitest";
import { LocalUploadService, sanitizeOriginalFilename } from "./uploads.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function tempDirectory(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "zeta-upload-"));
  tempDirs.push(value);
  return value;
}

describe("LocalUploadService", () => {
  test("JPEG/PNG/WebPの実体だけをWebPへ再エンコードしてmetadataを除去する", async () => {
    const directory = await tempDirectory();
    const source = await sharp({
      create: { width: 8, height: 6, channels: 3, background: "#663399" },
    }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const service = new LocalUploadService(directory);
    const accepted = await service.accept({
      buffer: source,
      originalFilename: "../顔\u0000写真.jpg",
    });
    const output = await readFile(join(directory, accepted.storageKey));
    const metadata = await sharp(output).metadata();

    expect(accepted.storageKey).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}\.webp$/);
    expect(accepted.originalFilename).toBe("顔写真.jpg");
    expect(accepted.mimeType).toBe("image/webp");
    expect(metadata.format).toBe("webp");
    expect(metadata.orientation).toBeUndefined();
    expect(metadata.exif).toBeUndefined();
  });

  test("MIME偽装、SVG、10MB超、4096px超を拒否する", async () => {
    const service = new LocalUploadService(await tempDirectory());
    await expect(service.accept({
      buffer: Buffer.from("not an image"),
      originalFilename: "fake.jpg",
    })).rejects.toMatchObject({ statusCode: 415 });
    await expect(service.accept({
      buffer: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
      originalFilename: "image.svg",
    })).rejects.toMatchObject({ statusCode: 415 });
    await expect(service.accept({
      buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
      originalFilename: "huge.jpg",
    })).rejects.toMatchObject({ statusCode: 413 });
    const tooWide = await sharp({
      create: { width: 4097, height: 1, channels: 3, background: "#fff" },
    }).png().toBuffer();
    await expect(service.accept({
      buffer: tooWide,
      originalFilename: "wide.png",
    })).rejects.toMatchObject({ statusCode: 400 });
  });
});

test("original filenameを表示用に安全化する", () => {
  expect(sanitizeOriginalFilename("../../a\u0000b?.png")).toBe("ab_.png");
  expect(sanitizeOriginalFilename("")).toBe("upload");
});
