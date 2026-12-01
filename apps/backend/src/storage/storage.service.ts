import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import { S3Service } from './s3.service';

export type RasterImageFormat = {
  ext: 'jpg' | 'png' | 'webp';
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
};

export type SnapshotContentResult =
  | {
      kind: 'stream';
      stream: Readable;
      contentType: string;
      contentLength?: number;
    }
  | {
      kind: 'file';
      filepath: string;
      contentType: string;
      contentLength: number;
    };

const MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024;
const DEFAULT_SIGNED_URL_TTL_SEC = 86400;

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private readonly storagePath: string;
  private readonly signingSecret: string;
  private readonly signedUrlTtlSec: number;

  constructor(
    private readonly config: ConfigService,
    private readonly s3: S3Service,
  ) {
    this.storagePath = path.resolve(
      config.get<string>('STORAGE_PATH', './snapshots'),
    );
    this.signingSecret =
      config.get<string>('SNAPSHOT_SIGNING_SECRET')?.trim() ||
      config.get<string>('JWT_SECRET')?.trim() ||
      '';
    const configuredTtl = Number(
      config.get<string | number>(
        'SNAPSHOT_URL_TTL_SEC',
        DEFAULT_SIGNED_URL_TTL_SEC,
      ),
    );
    this.signedUrlTtlSec =
      Number.isInteger(configuredTtl) && configuredTtl >= 60
        ? Math.min(configuredTtl, 7 * 86400)
        : DEFAULT_SIGNED_URL_TTL_SEC;
    this.ensureDirectory(this.storagePath);
  }

  private assertSafeCameraId(cameraId: string): string {
    if (
      typeof cameraId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(cameraId)
    ) {
      throw new BadRequestException('Invalid cameraId format');
    }
    return cameraId;
  }

  private assertSafeFilename(filename: string): string {
    if (
      typeof filename !== 'string' ||
      filename.includes('..') ||
      !/^[a-zA-Z0-9_.-]{1,255}$/.test(filename)
    ) {
      throw new BadRequestException('Invalid filename format');
    }
    return filename;
  }

  private sanitizeCameraIdForStorage(cameraId: string): string {
    if (typeof cameraId !== 'string' || !cameraId.trim()) {
      throw new BadRequestException('Invalid cameraId');
    }
    const safe = cameraId.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (!safe || safe.length > 128) {
      throw new BadRequestException('Invalid cameraId');
    }
    if (safe !== cameraId) {
      this.logger.warn(`Camera ID sanitized from "${cameraId}" to "${safe}"`);
    }
    return safe;
  }

  private ensureDirectory(dir: string): void {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      this.logger.log(`Created storage directory: ${dir}`);
    }
  }

  /**
   * Detect raster image format strictly from magic bytes.
   * Rejects SVG, XML, HTML, scripts, and arbitrary binary payloads.
   */
  detectImageFormat(buffer: Buffer): RasterImageFormat {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
      if (
        Buffer.isBuffer(buffer) &&
        buffer.length >= 3 &&
        buffer[0] === 0xff &&
        buffer[1] === 0xd8 &&
        buffer[2] === 0xff
      ) {
        return { ext: 'jpg', mime: 'image/jpeg' };
      }
      throw new BadRequestException(
        'Invalid or unsupported image payload; only JPEG, PNG, and WebP are allowed',
      );
    }

    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return { ext: 'jpg', mime: 'image/jpeg' };
    }

    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return { ext: 'png', mime: 'image/png' };
    }

    if (
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return { ext: 'webp', mime: 'image/webp' };
    }

    throw new BadRequestException(
      'Invalid or unsupported image payload; only JPEG, PNG, and WebP are allowed',
    );
  }

  private getSigningSecret(): string {
    if (!this.signingSecret) {
      throw new ServiceUnavailableException(
        'Snapshot signing secret is not configured',
      );
    }
    return this.signingSecret;
  }

  signSnapshotPath(
    cameraId: string,
    filename: string,
    ttlSeconds = this.signedUrlTtlSec,
  ): { sig: string; exp: number } {
    const safeCameraId = this.assertSafeCameraId(cameraId);
    const safeFilename = this.assertSafeFilename(filename);
    const exp =
      Math.floor(Date.now() / 1000) + Math.max(1, Math.trunc(ttlSeconds));
    const sig = createHmac('sha256', this.getSigningSecret())
      .update(`${safeCameraId}/${safeFilename}:${exp}`)
      .digest('hex');
    return { sig, exp };
  }

  verifySnapshotSignature(
    cameraId: string,
    filename: string,
    sig?: string,
    exp?: string | number,
  ): boolean {
    if (!this.signingSecret) return false;
    if (
      typeof sig !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(sig) ||
      exp === undefined
    ) {
      return false;
    }
    const expNum = typeof exp === 'number' ? exp : Number(exp);
    if (
      !Number.isSafeInteger(expNum) ||
      expNum < Math.floor(Date.now() / 1000)
    ) {
      return false;
    }
    try {
      const safeCameraId = this.assertSafeCameraId(cameraId);
      const safeFilename = this.assertSafeFilename(filename);
      const expected = createHmac('sha256', this.signingSecret)
        .update(`${safeCameraId}/${safeFilename}:${expNum}`)
        .digest();
      const actual = Buffer.from(sig, 'hex');
      return (
        actual.length === expected.length && timingSafeEqual(actual, expected)
      );
    } catch {
      return false;
    }
  }

  private mimeFromFilename(filename: string): string {
    const ext = path.extname(filename).toLowerCase();
    if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
    if (ext === '.png') return 'image/png';
    if (ext === '.webp') return 'image/webp';
    throw new BadRequestException('Unsupported snapshot file extension');
  }

  async saveSnapshot(
    cameraId: string,
    imageBuffer: Buffer,
    _ignoredExtension?: string,
  ): Promise<string> {
    void _ignoredExtension;
    if (
      !Buffer.isBuffer(imageBuffer) ||
      imageBuffer.length === 0 ||
      imageBuffer.length > MAX_SNAPSHOT_BYTES
    ) {
      throw new BadRequestException('Invalid snapshot size');
    }

    const format = this.detectImageFormat(imageBuffer);
    const safeCameraId = this.sanitizeCameraIdForStorage(cameraId);
    const filename = `${Date.now()}.${format.ext}`;
    const s3Key = `snapshots/${safeCameraId}/${filename}`;

    let storedInS3 = false;
    if (this.s3.isEnabled()) {
      try {
        await this.s3.upload(s3Key, imageBuffer, format.mime);
        storedInS3 = true;
        this.logger.debug(`Snapshot uploaded to S3: ${s3Key}`);
      } catch (err) {
        this.logger.warn(
          `S3 upload failed, falling back to local: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    if (!storedInS3) {
      const cameraDir = path.join(this.storagePath, safeCameraId);
      this.ensureDirectory(cameraDir);
      const filepath = path.join(cameraDir, filename);
      await fs.promises.writeFile(filepath, imageBuffer);
      this.logger.debug(`Snapshot saved locally: ${filepath}`);
    }

    const { sig, exp } = this.signSnapshotPath(safeCameraId, filename);
    return `/api/storage/snapshot/${safeCameraId}/${filename}?sig=${sig}&exp=${exp}`;
  }

  async saveSnapshotBase64(
    cameraId: string,
    base64Data: string,
  ): Promise<string> {
    if (typeof base64Data !== 'string' || !base64Data.trim()) {
      throw new BadRequestException('Snapshot image data is required');
    }

    const trimmed = base64Data.trim();
    let declaredExt: 'jpg' | 'png' | 'webp' | null = null;
    let rawBase64 = trimmed;

    if (trimmed.startsWith('data:')) {
      const matches = trimmed.match(
        /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i,
      );
      if (!matches) {
        throw new BadRequestException(
          'Unsupported image data URI; only JPEG, PNG, and WebP are allowed',
        );
      }
      const rawType = matches[1].toLowerCase();
      declaredExt =
        rawType === 'jpeg' || rawType === 'jpg'
          ? 'jpg'
          : (rawType as 'png' | 'webp');
      rawBase64 = matches[2];
    } else if (!/^[A-Za-z0-9+/=\s]+$/.test(trimmed)) {
      throw new BadRequestException('Invalid base64 image payload');
    }

    const normalized = rawBase64.replace(/\s+/g, '');
    const buffer = Buffer.from(normalized, 'base64');
    if (buffer.length === 0) {
      throw new BadRequestException('Empty snapshot image payload');
    }

    const detected = this.detectImageFormat(buffer);
    if (declaredExt && declaredExt !== detected.ext) {
      throw new BadRequestException(
        'Image content does not match declared image MIME type',
      );
    }

    return this.saveSnapshot(cameraId, buffer, detected.ext);
  }

  async getSnapshot(
    cameraId: string,
    filename: string,
  ): Promise<SnapshotContentResult> {
    const safeCameraId = this.assertSafeCameraId(cameraId);
    const safeFilename = this.assertSafeFilename(filename);
    const contentType = this.mimeFromFilename(safeFilename);

    if (this.s3.isEnabled()) {
      const s3Key = `snapshots/${safeCameraId}/${safeFilename}`;
      const object = await this.s3.getObjectStream(s3Key);
      if (object) {
        return {
          kind: 'stream',
          stream: object.stream,
          contentType: object.contentType || contentType,
          contentLength: object.contentLength,
        };
      }
    }

    const filepath = path.resolve(this.storagePath, safeCameraId, safeFilename);
    if (!filepath.startsWith(this.storagePath + path.sep)) {
      throw new BadRequestException('Invalid snapshot path');
    }
    try {
      const stat = await fs.promises.stat(filepath);
      if (!stat.isFile()) {
        throw new NotFoundException('Snapshot not found');
      }
      return {
        kind: 'file',
        filepath,
        contentType,
        contentLength: stat.size,
      };
    } catch (err) {
      if (err instanceof NotFoundException) throw err;
      throw new NotFoundException('Snapshot not found');
    }
  }

  getStoragePath(): string {
    return this.storagePath;
  }

  getLocalFilepath(cameraId: string, filename: string): string {
    const safeCameraId = this.sanitizeCameraIdForStorage(cameraId);
    const safeFilename = this.assertSafeFilename(filename);
    return path.join(this.storagePath, safeCameraId, safeFilename);
  }
}
