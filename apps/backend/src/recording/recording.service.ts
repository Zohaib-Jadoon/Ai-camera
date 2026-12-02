import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import ffmpeg from 'fluent-ffmpeg';
import { path as ffmpegPath } from '@ffmpeg-installer/ffmpeg';
import { PrismaService } from '../prisma/prisma.service';
import { S3Service } from '../storage/s3.service';
import { CameraCredentials } from '../common/utils/camera-credentials';
import { recordingPrivacy } from './privacy-policy';

const MAX_BYTES = 128 * 1024 * 1024;
const PURGE_BATCH_SIZE = 100;
const SHUTDOWN_WAIT_MS = 5000;

const summary = {
  id: true,
  camera_id: true,
  trigger: true,
  duration_sec: true,
  size_bytes: true,
  started_at: true,
  ended_at: true,
  createdAt: true,
  status: true,
  failure_code: true,
  sha256: true,
} as const;

interface CaptureRecordingRecord {
  id: string;
  camera_id: string;
  filepath: string | null;
  duration_sec: number | null;
  privacy_hash: string | null;
}

class PermanentRecordingError extends Error {
  constructor(
    public readonly failureCode: string,
    message: string,
  ) {
    super(message);
  }
}

export interface RecordingDownloadResult {
  filepath?: string;
  buffer?: Buffer;
  size: number;
  sha256: string;
  cleanup?: () => Promise<void>;
}

/** Single recorder instance with a persistent spool. No unmasked local fallback. */
@Injectable()
export class RecordingService implements OnModuleDestroy {
  private readonly logger = new Logger(RecordingService.name);
  private active = new Map<string, ffmpeg.FfmpegCommand | null>();
  private activeTasks = new Set<Promise<void>>();
  private cooldown = new Map<string, number>();
  private recovering = false;
  private destroyed = false;
  private readonly spool: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3: S3Service,
    private readonly config: ConfigService,
  ) {
    this.spool = path.resolve(
      config.get('TEMP_RECORDINGS_DIR', './temp_recordings'),
    );
    fs.mkdirSync(this.spool, { recursive: true });
  }

  async startClip(
    cameraId: string,
    trigger: string,
    durationSec = 30,
    _ignoredEngineUrl?: string,
  ) {
    void _ignoredEngineUrl;
    if (
      !Number.isInteger(durationSec) ||
      durationSec < 1 ||
      durationSec > 120 ||
      typeof trigger !== 'string' ||
      trigger.length > 120
    ) {
      throw new BadRequestException('Invalid recording request');
    }
    if (
      this.destroyed ||
      this.active.has(cameraId) ||
      Date.now() - (this.cooldown.get(cameraId) ?? 0) < 60_000
    ) {
      return null;
    }
    if (!this.s3.isEnabled()) {
      throw new ServiceUnavailableException(
        'Recording object storage is not configured',
      );
    }
    if (this.active.size >= 4) {
      throw new ServiceUnavailableException('Recording capacity reached');
    }
    this.active.set(cameraId, null);
    try {
      const camera = await this.prisma.camera.findUniqueOrThrow({
        where: { id: cameraId },
        include: { privacyMasks: true },
      });
      if (this.destroyed) {
        this.active.delete(cameraId);
        return null;
      }
      const policy = recordingPrivacy(camera.privacyMasks);
      const url = new CameraCredentials(this.config).decrypt(
        camera.record_url || camera.rtsp_url,
      );
      const space = await fs.promises.statfs(this.spool);
      if (space.bavail * space.bsize < MAX_BYTES * 2) {
        throw new ServiceUnavailableException('Recording spool is full');
      }
      if (this.destroyed) {
        this.active.delete(cameraId);
        return null;
      }
      const id = randomUUID();
      const filepath = path.join(this.spool, `${id}.mp4`);
      const recording = await this.prisma.recording.create({
        data: {
          id,
          camera_id: cameraId,
          trigger,
          started_at: new Date(),
          duration_sec: durationSec,
          status: 'RECORDING',
          filepath,
          privacy_hash: policy.hash,
        },
      });
      if (this.destroyed) {
        this.active.delete(cameraId);
        await this.prisma.recording
          .update({
            where: { id: recording.id },
            data: { status: 'FAILED', failure_code: 'INTERRUPTED' },
          })
          .catch(() => {});
        return null;
      }
      for (const [key, time] of this.cooldown) {
        if (Date.now() - time > 60_000) this.cooldown.delete(key);
      }
      this.cooldown.set(cameraId, Date.now());
      const task = this.capture(recording, url, policy.filters).finally(() => {
        this.active.delete(cameraId);
        this.activeTasks.delete(task);
      });
      this.activeTasks.add(task);
      void task;
      return recording;
    } catch (error) {
      this.active.delete(cameraId);
      throw error;
    }
  }

  private async capture(
    recording: CaptureRecordingRecord,
    url: string,
    filters: string[],
  ) {
    try {
      const durationSec = recording.duration_sec ?? 30;
      const filepath = this.safeSpool(recording.filepath ?? '');
      await new Promise<void>((resolve, reject) => {
        if (this.destroyed) {
          reject(new Error('shutdown'));
          return;
        }
        const command = ffmpeg(url)
          .setFfmpegPath(this.config.get<string>('FFMPEG_PATH') || ffmpegPath)
          .inputOptions(['-rtsp_transport', 'tcp', '-rw_timeout', '10000000'])
          .outputOptions([
            '-t',
            String(durationSec),
            '-fs',
            String(MAX_BYTES),
            '-an',
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-pix_fmt',
            'yuv420p',
            '-movflags',
            '+faststart',
          ])
          .output(filepath);
        if (filters.length) command.videoFilters(filters);
        const timeout = setTimeout(
          () => {
            command.kill('SIGKILL');
            reject(new Error('timeout'));
          },
          (durationSec + 20) * 1000,
        );
        command.on('end', () => {
          clearTimeout(timeout);
          resolve();
        });
        command.on('error', () => {
          clearTimeout(timeout);
          reject(new Error('capture failed'));
        });
        if (this.destroyed) {
          clearTimeout(timeout);
          reject(new Error('shutdown'));
          return;
        }
        this.active.set(recording.camera_id, command);
        try {
          command.run();
        } catch {
          clearTimeout(timeout);
          reject(new Error('capture failed'));
        }
      });
      // A marker proves FFmpeg completed; survive a DB outage immediately after capture.
      const clip = await fs.promises.open(filepath, 'r+');
      try {
        await clip.sync();
      } finally {
        await clip.close();
      }
      const marker = await fs.promises.open(`${filepath}.complete`, 'wx');
      try {
        await marker.sync();
      } finally {
        await marker.close();
      }
      if (!this.destroyed) {
        await this.publish(recording);
      }
    } catch {
      this.logger.warn('Recording incomplete or pending recovery');
      const complete = Boolean(
        recording.filepath && fs.existsSync(`${recording.filepath}.complete`),
      );
      await this.prisma.recording
        .update({
          where: { id: recording.id },
          data: {
            status: complete ? 'UPLOADING' : 'FAILED',
            failure_code: complete ? 'STORAGE_RETRY' : 'CAPTURE_FAILED',
          },
        })
        .catch(() => {});
    }
  }

  private safeSpool(filepath: string): string {
    const resolved = path.resolve(filepath);
    if (
      path.dirname(resolved) !== this.spool ||
      !/^[a-f0-9-]+\.mp4$/.test(path.basename(resolved))
    ) {
      throw new PermanentRecordingError(
        'INVALID_SPOOL',
        'Invalid spool reference',
      );
    }
    return resolved;
  }

  private async unlinkSpoolFiles(filepath: string): Promise<void> {
    await fs.promises.unlink(filepath).catch(() => {});
    await fs.promises.unlink(`${filepath}.complete`).catch(() => {});
  }

  private async publish(recording: CaptureRecordingRecord) {
    const filepath = this.safeSpool(recording.filepath ?? '');
    if (!fs.existsSync(`${filepath}.complete`)) {
      throw new PermanentRecordingError('INTERRUPTED', 'Capture incomplete');
    }
    const masks = await this.prisma.privacyMask.findMany({
      where: { camera_id: recording.camera_id },
    });
    let policyHash: string;
    try {
      policyHash = recordingPrivacy(masks).hash;
    } catch {
      throw new PermanentRecordingError(
        'INVALID_PRIVACY_POLICY',
        'Invalid recording privacy policy',
      );
    }
    if (policyHash !== recording.privacy_hash) {
      await this.prisma.recording.update({
        where: { id: recording.id },
        data: { status: 'FAILED', failure_code: 'PRIVACY_CHANGED' },
      });
      await this.unlinkSpoolFiles(filepath);
      return;
    }

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(filepath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new PermanentRecordingError(
          'MISSING_CLIP',
          'Recording clip missing from spool',
        );
      }
      throw err;
    }
    if (!stat.size || stat.size >= MAX_BYTES) {
      throw new PermanentRecordingError('INVALID_SIZE', 'Invalid clip size');
    }

    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(filepath)) {
      hash.update(chunk as Buffer);
    }
    const sha256 = hash.digest('hex');
    const key = `recordings/${recording.id}.mp4`;
    await this.prisma.recording.update({
      where: { id: recording.id },
      data: { status: 'UPLOADING' },
    });
    await this.s3.uploadFile(key, filepath, stat.size, sha256);
    // Read back and verify persisted bytes, not just an upload response/ETag.
    await this.s3.verifiedDownload(key, sha256, MAX_BYTES);
    // Masks may change during a slow upload/readback. Never mark such a clip READY.
    const currentMasks = await this.prisma.privacyMask.findMany({
      where: { camera_id: recording.camera_id },
    });
    if (recordingPrivacy(currentMasks).hash !== recording.privacy_hash) {
      await this.prisma.recording.update({
        where: { id: recording.id },
        data: {
          status: 'FAILED',
          failure_code: 'PRIVACY_CHANGED',
          object_key: key,
        },
      });
      return;
    }
    await this.prisma.recording.update({
      where: { id: recording.id },
      data: {
        status: 'READY',
        object_key: key,
        sha256,
        size_bytes: stat.size,
        ended_at: (await fs.promises.stat(`${filepath}.complete`)).mtime,
        failure_code: null,
      },
    });
    await this.unlinkSpoolFiles(filepath);
  }

  @Cron('*/30 * * * * *')
  async recoverPending() {
    if (this.recovering || this.destroyed || !this.s3.isEnabled()) return;
    this.recovering = true;
    try {
      const pending = await this.prisma.recording.findMany({
        where: { status: { in: ['RECORDING', 'UPLOADING'] } },
        take: 50,
        orderBy: { started_at: 'asc' },
      });
      for (const recording of pending) {
        if (this.destroyed) break;
        if (this.active.has(recording.camera_id)) continue;
        let safePath: string | null = null;
        try {
          safePath = this.safeSpool(recording.filepath ?? '');
          if (fs.existsSync(`${safePath}.complete`)) {
            await this.publish(recording);
          } else {
            await fs.promises.unlink(safePath).catch(() => {});
            await this.prisma.recording.update({
              where: { id: recording.id },
              data: { status: 'FAILED', failure_code: 'INTERRUPTED' },
            });
          }
        } catch (err: unknown) {
          if (err instanceof PermanentRecordingError) {
            if (safePath) {
              await this.unlinkSpoolFiles(safePath);
            }
            await this.prisma.recording
              .update({
                where: { id: recording.id },
                data: { status: 'FAILED', failure_code: err.failureCode },
              })
              .catch(() => {});
            this.logger.warn(
              'Recording recovery item failed; continuing batch',
            );
          } else {
            this.logger.warn('Recording storage retry pending');
          }
        }
      }
    } catch {
      this.logger.warn('Recording recovery unavailable');
    } finally {
      this.recovering = false;
    }
  }

  async download(id: string): Promise<RecordingDownloadResult> {
    const recording = await this.prisma.recording.findUniqueOrThrow({
      where: { id },
    });
    const masks = await this.prisma.privacyMask.findMany({
      where: { camera_id: recording.camera_id },
    });
    if (
      recording.status !== 'READY' ||
      !recording.object_key ||
      !recording.sha256 ||
      recordingPrivacy(masks).hash !== recording.privacy_hash
    ) {
      throw new ServiceUnavailableException(
        'Recording is not verified under the current privacy policy',
      );
    }

    let tmpPath: string | undefined;
    try {
      const s3WithFile = this.s3 as S3Service & {
        verifiedDownloadToFile?: (
          key: string,
          expectedHash: string,
          destPath: string,
          maxBytes?: number,
        ) => Promise<number>;
      };

      if (typeof s3WithFile.verifiedDownloadToFile === 'function') {
        tmpPath = path.join(this.spool, `dl-${randomUUID()}.mp4`);
        const size = await s3WithFile.verifiedDownloadToFile(
          recording.object_key,
          recording.sha256,
          tmpPath,
          MAX_BYTES,
        );
        const latestMasks = await this.prisma.privacyMask.findMany({
          where: { camera_id: recording.camera_id },
        });
        if (recordingPrivacy(latestMasks).hash !== recording.privacy_hash) {
          throw new Error('Privacy policy changed during download');
        }
        const cleanupPath = tmpPath;
        tmpPath = undefined;
        return {
          filepath: cleanupPath,
          size,
          sha256: recording.sha256,
          cleanup: async () => {
            await fs.promises.unlink(cleanupPath).catch(() => {});
          },
        };
      }

      const buffer = await this.s3.verifiedDownload(
        recording.object_key,
        recording.sha256,
      );
      const latestMasks = await this.prisma.privacyMask.findMany({
        where: { camera_id: recording.camera_id },
      });
      if (recordingPrivacy(latestMasks).hash !== recording.privacy_hash) {
        throw new Error('Privacy policy changed during download');
      }
      return {
        buffer,
        size: buffer.length,
        sha256: recording.sha256,
      };
    } catch {
      if (tmpPath) {
        await fs.promises.unlink(tmpPath).catch(() => {});
      }
      throw new ServiceUnavailableException(
        'Recording integrity or storage unavailable',
      );
    }
  }

  async purgeOldClips(days = 7) {
    if (!Number.isInteger(days) || days < 1 || days > 3650) {
      throw new BadRequestException(
        'Retention must be an integer between 1 and 3650 days',
      );
    }
    const cutoff = new Date(Date.now() - days * 86_400_000);
    let count = 0;

    while (!this.destroyed) {
      const rows = await this.prisma.recording.findMany({
        where: {
          started_at: { lt: cutoff },
          status: { in: ['READY', 'FAILED', 'LEGACY'] },
        },
        orderBy: { started_at: 'asc' },
        take: PURGE_BATCH_SIZE,
      });
      if (!rows.length) break;

      for (const row of rows) {
        if (row.object_key) await this.s3.delete(row.object_key);
        if (row.filepath && row.status !== 'LEGACY') {
          const filepath = this.safeSpool(row.filepath);
          for (const target of [filepath, `${filepath}.complete`]) {
            await fs.promises
              .unlink(target)
              .catch((e: NodeJS.ErrnoException) => {
                if (e.code !== 'ENOENT') throw e;
              });
          }
        }
        await this.prisma.recording.delete({ where: { id: row.id } });
        count++;
      }

      if (rows.length < PURGE_BATCH_SIZE) break;
    }

    return count;
  }

  findById(id: string) {
    return this.prisma.recording.findUnique({ where: { id } });
  }
  findByCamera(cameraId: string, limit = 50) {
    return this.list({ camera_id: cameraId }, limit);
  }
  findAll(trigger?: string, limit = 100) {
    return this.list(trigger ? { trigger } : {}, limit);
  }
  private async list(where: Prisma.RecordingWhereInput, limit: number) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new BadRequestException(
        'Limit must be an integer between 1 and 500',
      );
    }
    return this.prisma.recording.findMany({
      where,
      select: {
        ...summary,
        camera: { select: { name: true, location: true } },
      },
      orderBy: { started_at: 'desc' },
      take: limit,
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.destroyed = true;
    for (const command of this.active.values()) {
      command?.kill('SIGKILL');
    }
    if (this.activeTasks.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...this.activeTasks]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, SHUTDOWN_WAIT_MS);
          timer.unref();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
  }
}
