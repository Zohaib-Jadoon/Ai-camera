import {
  BadRequestException,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import request from 'supertest';
import { S3Service } from './s3.service';
import { SnapshotAuthGuard } from './snapshot-auth.guard';
import { StorageController } from './storage.controller';
import { StorageService } from './storage.service';

const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const WEBP_BYTES = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1');

describe('StorageService magic-byte validation & HMAC snapshots', () => {
  let tmpDir: string;
  let s3: {
    isEnabled: jest.Mock;
    upload: jest.Mock;
    getObjectStream: jest.Mock;
  };
  let service: StorageService;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'madad-storage-test-'),
    );
    s3 = {
      isEnabled: jest.fn().mockReturnValue(false),
      upload: jest.fn().mockResolvedValue('key'),
      getObjectStream: jest.fn().mockResolvedValue(null),
    };
    service = new StorageService(
      new ConfigService({
        STORAGE_PATH: tmpDir,
        JWT_SECRET: 'test-snapshot-hmac-secret-123456',
      }),
      s3 as unknown as S3Service,
    );
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('accepts JPEG, PNG, and WebP magic bytes and returns relative HMAC-signed snapshot URLs', async () => {
    for (const [mime, buf, ext] of [
      ['image/jpeg', JPEG_BYTES, 'jpg'],
      ['image/png', PNG_BYTES, 'png'],
      ['image/webp', WEBP_BYTES, 'webp'],
    ] as const) {
      const dataUri = `data:${mime};base64,${buf.toString('base64')}`;
      const url = await service.saveSnapshotBase64('cam-1', dataUri);
      expect(url).toMatch(
        new RegExp(
          `^/api/storage/snapshot/cam-1/\\d+\\.${ext}\\?sig=[a-f0-9]{64}&exp=\\d+$`,
        ),
      );
      const parsed = new URL(url, 'http://localhost');
      const filename = path.basename(parsed.pathname);
      expect(
        service.verifySnapshotSignature(
          'cam-1',
          filename,
          parsed.searchParams.get('sig') ?? undefined,
          parsed.searchParams.get('exp') ?? undefined,
        ),
      ).toBe(true);
    }
  });

  it('rejects SVG, HTML, arbitrary binary payloads, and mismatched MIME headers', async () => {
    await expect(
      service.saveSnapshotBase64(
        'cam-1',
        `data:image/svg+xml;base64,${Buffer.from('<svg onload="alert(1)"/>').toString('base64')}`,
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.saveSnapshotBase64(
        'cam-1',
        Buffer.from('<html><script>alert(1)</script></html>').toString(
          'base64',
        ),
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.saveSnapshotBase64(
        'cam-1',
        `data:image/png;base64,${JPEG_BYTES.toString('base64')}`,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects tampered or expired HMAC signatures and serves local or S3 snapshots when valid', async () => {
    const signedUrl = await service.saveSnapshot('cam-1', PNG_BYTES);
    const parsed = new URL(signedUrl, 'http://localhost');
    const filename = path.basename(parsed.pathname);
    const sig = parsed.searchParams.get('sig')!;
    const exp = parsed.searchParams.get('exp')!;

    expect(
      service.verifySnapshotSignature('cam-1', filename, '0'.repeat(64), exp),
    ).toBe(false);
    expect(
      service.verifySnapshotSignature(
        'cam-1',
        filename,
        sig,
        String(Math.floor(Date.now() / 1000) - 10),
      ),
    ).toBe(false);

    const module = await Test.createTestingModule({
      controllers: [StorageController],
      providers: [
        { provide: StorageService, useValue: service },
        SnapshotAuthGuard,
      ],
    }).compile();
    const app = module.createNestApplication();
    await app.init();

    const server = app.getHttpServer() as Parameters<typeof request>[0];
    try {
      await request(server)
        .get(
          `/storage/snapshot/cam-1/${filename}?sig=${'0'.repeat(64)}&exp=${exp}`,
        )
        .expect(403);

      const localRes = await request(server)
        .get(`/storage/snapshot/cam-1/${filename}?sig=${sig}&exp=${exp}`)
        .expect(200);
      expect(localRes.headers['content-type']).toContain('image/png');
      expect(Buffer.from(localRes.body)).toEqual(PNG_BYTES);

      // S3 stream path
      s3.isEnabled.mockReturnValue(true);
      s3.getObjectStream.mockResolvedValue({
        stream: Readable.from([JPEG_BYTES]),
        contentType: 'image/jpeg',
        contentLength: JPEG_BYTES.length,
      });
      const s3Url = await service.saveSnapshot('cam-2', JPEG_BYTES);
      const s3Parsed = new URL(s3Url, 'http://localhost');
      const s3Res = await request(server)
        .get(s3Parsed.pathname.replace(/^\/api/, '') + s3Parsed.search)
        .expect(200);
      expect(s3Res.headers['content-type']).toContain('image/jpeg');
      expect(Buffer.from(s3Res.body)).toEqual(JPEG_BYTES);
    } finally {
      await app.close();
    }
  });

  it('guards SnapshotAuthGuard directly against invalid signatures', () => {
    const guard = new SnapshotAuthGuard(service);
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({
          params: { cameraId: 'cam-1', filename: '123.png' },
          query: { sig: 'bad', exp: '9999999999' },
        }),
      }),
    } as unknown as ExecutionContext;
    expect(() => guard.canActivate(ctx)).toThrow(ForbiddenException);
  });
});
