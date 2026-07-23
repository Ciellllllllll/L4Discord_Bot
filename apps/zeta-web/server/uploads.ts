import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileTypeFromBuffer } from "file-type";
import sharp, { type Metadata, type OutputInfo } from "sharp";
import { ulid } from "ulid";
import type { AcceptedUpload, UploadService } from "./content.js";

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 4_096;
const ACCEPTED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const STORAGE_KEY_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}\.webp$/;

function uploadError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

export function sanitizeOriginalFilename(value: string): string {
  const leaf = basename(value.replaceAll("\\", "/"))
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .trim();
  if (!leaf || leaf === "." || leaf === "..") return "upload";
  return leaf.slice(0, 255);
}

export class LocalUploadService implements UploadService {
  constructor(private readonly directory: string) {}

  async accept(value: { buffer: Buffer; originalFilename: string }): Promise<AcceptedUpload> {
    if (value.buffer.byteLength > MAX_UPLOAD_BYTES) {
      throw uploadError(413, "Image exceeds 10MB");
    }
    const detected = await fileTypeFromBuffer(value.buffer);
    if (!detected || !ACCEPTED_IMAGE_TYPES.has(detected.mime)) {
      throw uploadError(415, "Only JPEG, PNG, and WebP images are accepted");
    }

    let metadata: Metadata;
    try {
      metadata = await sharp(value.buffer, { animated: false }).metadata();
    } catch {
      throw uploadError(415, "Invalid image");
    }
    if (
      !metadata.width
      || !metadata.height
      || metadata.width > MAX_IMAGE_DIMENSION
      || metadata.height > MAX_IMAGE_DIMENSION
    ) {
      throw uploadError(400, "Image dimensions must not exceed 4096x4096");
    }

    let output: Buffer;
    let info: OutputInfo;
    try {
      ({ data: output, info } = await sharp(value.buffer, { animated: false })
        .rotate()
        .webp({ quality: 88, effort: 4 })
        .toBuffer({ resolveWithObject: true }));
    } catch {
      throw uploadError(415, "Invalid image");
    }
    if (info.width > MAX_IMAGE_DIMENSION || info.height > MAX_IMAGE_DIMENSION) {
      throw uploadError(400, "Image dimensions must not exceed 4096x4096");
    }

    const storageKey = `${ulid()}.webp`;
    await mkdir(this.directory, { recursive: true });
    await writeFile(join(this.directory, storageKey), output, { flag: "wx" });
    return {
      storageKey,
      originalFilename: sanitizeOriginalFilename(value.originalFilename),
      mimeType: "image/webp",
      byteSize: output.byteLength,
      width: info.width,
      height: info.height,
    };
  }

  async read(storageKey: string): Promise<Buffer> {
    if (!STORAGE_KEY_PATTERN.test(storageKey)) throw uploadError(404, "Asset not found");
    return readFile(join(this.directory, storageKey));
  }

  async remove(storageKey: string): Promise<void> {
    if (!STORAGE_KEY_PATTERN.test(storageKey)) return;
    await rm(join(this.directory, storageKey), { force: true });
  }
}
