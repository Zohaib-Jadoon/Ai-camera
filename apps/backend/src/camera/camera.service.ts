import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Camera, CameraStatus } from '@prisma/client';
import { randomUUID } from 'crypto';
import {
  CameraCredentials,
  validateCameraUrl,
} from '../common/utils/camera-credentials';
import { redactRtsp } from '../common/utils/crypto.utils';
import { EventsGateway } from '../events/events.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { BulkImportCamerasDto } from './dto/bulk-import-cameras.dto';
import { CreateCameraDto } from './dto/create-camera.dto';
import { UpdateCameraDto } from './dto/update-camera.dto';

interface StreamTestGatewayPayload {
  ok?: boolean;
  resolution?: number[] | null;
  fps?: number | null;
}

// Forward reference avoids circular module dependency
// EventsGateway -> CameraService -> EventsGateway
// Injected as optional so CameraService still works in isolation (tests).
@Injectable()
export class CameraService {
  private readonly credentials: CameraCredentials;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    @Optional()
    @Inject(forwardRef(() => EventsGateway))
    private readonly gateway?: EventsGateway,
  ) {
    this.credentials = new CameraCredentials(this.configService);
  }

  private redactCamera<T extends Camera>(camera: T): T {
    return {
      ...camera,
      rtsp_url: redactRtsp(camera.rtsp_url),
      detect_url: camera.detect_url
        ? redactRtsp(camera.detect_url)
        : camera.detect_url,
      record_url: camera.record_url
        ? redactRtsp(camera.record_url)
        : camera.record_url,
    };
  }

  private validateStreamUrls(urls: {
    rtsp_url?: string;
    detect_url?: string;
    record_url?: string;
  }): void {
    if (urls.rtsp_url !== undefined) validateCameraUrl(urls.rtsp_url);
    if (urls.detect_url !== undefined) validateCameraUrl(urls.detect_url);
    if (urls.record_url !== undefined) validateCameraUrl(urls.record_url);
  }

  /**
   * Lists cameras with redacted URLs without decrypting stored credentials,
   * avoiding decryption overhead and preventing one bad key from failing listings.
   */
  async findAll(): Promise<Camera[]> {
    const cameras = await this.prisma.camera.findMany({
      include: { zones: true },
      orderBy: { createdAt: 'asc' },
    });
    return cameras.map((cam) => this.redactCamera(cam));
  }

  /**
   * Returns decrypted camera configurations for authenticated internal AI Engine
   * synchronization only (never exposed to browser clients).
   */
  async findAllForEngine(): Promise<Camera[]> {
    const cameras = await this.prisma.camera.findMany({
      include: { zones: true },
      orderBy: { createdAt: 'asc' },
    });
    return cameras.map((cam) => ({
      ...cam,
      rtsp_url: this.credentials.decrypt(cam.rtsp_url),
      detect_url: cam.detect_url
        ? this.credentials.decrypt(cam.detect_url)
        : cam.detect_url,
      record_url: cam.record_url
        ? this.credentials.decrypt(cam.record_url)
        : cam.record_url,
    }));
  }

  async findOne(id: string): Promise<Camera | null> {
    const camera = await this.prisma.camera.findUnique({
      where: { id },
      include: { zones: true },
    });
    if (!camera) return null;
    return this.redactCamera(camera);
  }

  async create(dto: CreateCameraDto): Promise<Camera> {
    this.validateStreamUrls(dto);
    const camera = await this.prisma.camera.create({
      data: {
        name: dto.name,
        rtsp_url: this.credentials.encrypt(dto.rtsp_url),
        location: dto.location,
        detect_url: dto.detect_url
          ? this.credentials.encrypt(dto.detect_url)
          : undefined,
        record_url: dto.record_url
          ? this.credentials.encrypt(dto.record_url)
          : undefined,
        ...(dto.sop_name !== undefined ? { sop_name: dto.sop_name } : {}),
        ...(dto.status ? { status: dto.status } : {}),
      },
    });
    this.gateway?.broadcastCameraSync().catch(() => {});
    return this.redactCamera(camera);
  }

  async update(id: string, dto: UpdateCameraDto): Promise<Camera> {
    this.validateStreamUrls(dto);
    const current = await this.prisma.camera.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('Camera not found');
    const next = {
      ...current,
      ...Object.fromEntries(
        Object.entries(dto).filter(([, value]) => value !== undefined),
      ),
    };
    if (
      next.movement_role &&
      next.movement_role !== 'OFF' &&
      (!next.group_id || !next.face_enabled)
    ) {
      throw new BadRequestException(
        'Room tracking requires a room (camera group) and face recognition',
      );
    }
    if (
      dto.group_id &&
      !(await this.prisma.cameraGroup.findUnique({
        where: { id: dto.group_id },
      }))
    ) {
      throw new BadRequestException('Selected room does not exist');
    }
    if (next.reid_enabled && !next.reid_group?.trim()) {
      throw new BadRequestException(
        'Choose a tracking group before enabling cross-camera matching',
      );
    }
    if (
      next.attendance_role &&
      next.attendance_role !== 'OFF' &&
      next.face_enabled === false
    ) {
      throw new BadRequestException(
        'Attendance cameras must have face recognition enabled',
      );
    }

    const {
      face_enabled,
      face_det_size,
      face_min_pixels,
      face_match_threshold,
      attendance_role,
      reid_enabled,
      reid_group,
      count_enabled,
    } = dto;

    const camera = await this.prisma.camera.update({
      where: { id },
      data: {
        group_id: dto.group_id,
        movement_role: dto.movement_role,
        face_enabled,
        face_det_size,
        face_min_pixels,
        face_match_threshold,
        attendance_role,
        reid_enabled,
        reid_group,
        count_enabled,
        ...(dto.name ? { name: dto.name } : {}),
        ...(dto.rtsp_url
          ? { rtsp_url: this.credentials.encrypt(dto.rtsp_url) }
          : {}),
        ...(dto.detect_url
          ? { detect_url: this.credentials.encrypt(dto.detect_url) }
          : {}),
        ...(dto.record_url
          ? { record_url: this.credentials.encrypt(dto.record_url) }
          : {}),
        ...(dto.location !== undefined ? { location: dto.location } : {}),
        ...(dto.status ? { status: dto.status } : {}),
        ...(dto.sop_name !== undefined ? { sop_name: dto.sop_name } : {}),
      },
    });
    this.gateway?.broadcastCameraSync().catch(() => {});
    return this.redactCamera(camera);
  }

  async remove(id: string): Promise<Camera> {
    const camera = await this.prisma.camera.delete({ where: { id } });
    this.gateway?.broadcastCameraSync().catch(() => {});
    return this.redactCamera(camera);
  }

  async updateHealthStatus(
    cameraId: string,
    status: CameraStatus,
  ): Promise<Camera> {
    const camera = await this.prisma.camera.update({
      where: { id: cameraId },
      data: { status, last_seen: new Date() },
    });
    return this.redactCamera(camera);
  }

  async findUnhealthy(): Promise<Camera[]> {
    const cameras = await this.prisma.camera.findMany({
      where: {
        status: { in: [CameraStatus.OFFLINE, CameraStatus.ERROR] },
      },
      orderBy: { last_seen: 'desc' },
    });
    return cameras.map((cam) => this.redactCamera(cam));
  }

  async bulkImport(
    dto: BulkImportCamerasDto,
  ): Promise<{ created: number; errors: string[] }> {
    const errors: string[] = [];
    let created = 0;

    for (const item of dto.cameras) {
      try {
        this.validateStreamUrls({
          rtsp_url: item.rtsp_url,
          detect_url: item.detect_url,
          record_url: item.record_url,
        });
        await this.prisma.camera.create({
          data: {
            name: item.name,
            rtsp_url: this.credentials.encrypt(item.rtsp_url),
            location: item.location,
            detect_url: item.detect_url
              ? this.credentials.encrypt(item.detect_url)
              : undefined,
            record_url: item.record_url
              ? this.credentials.encrypt(item.record_url)
              : undefined,
            group_id: item.group_id,
          },
        });
        created++;
      } catch {
        errors.push(
          `${item.name}: Camera could not be imported; check the stream URL and camera group.`,
        );
      }
    }

    this.gateway?.broadcastCameraSync().catch(() => {});
    return { created, errors };
  }

  /**
   * Test RTSP stream reachability via the AI Engine Socket.IO bridge.
   */
  async testConnection(
    id: string,
    rtspUrl?: string,
  ): Promise<{
    ok: boolean;
    message: string;
    resolution: number[] | null;
    fps: number | null;
  }> {
    if (rtspUrl !== undefined) {
      validateCameraUrl(rtspUrl);
    }

    let url = rtspUrl;
    if (!url) {
      const camera = await this.prisma.camera.findUnique({ where: { id } });
      if (!camera) throw new NotFoundException(`Camera ${id} not found`);
      url = this.credentials.decrypt(camera.rtsp_url);
      validateCameraUrl(url);
    }

    const gateway = this.gateway;
    if (
      !gateway ||
      typeof gateway.isAiEngineConnected !== 'function' ||
      !gateway.isAiEngineConnected()
    ) {
      return {
        ok: false,
        message:
          'AI Engine is not connected — start the AI Engine service first.',
        resolution: null,
        fps: null,
      };
    }

    const requestId = `test-${randomUUID()}`;

    const result = await new Promise<{
      ok: boolean;
      message: string;
      resolution: number[] | null;
      fps: number | null;
    }>((resolve) => {
      const timeout = setTimeout(() => {
        gateway.streamTestBus.removeAllListeners(requestId);
        resolve({
          ok: false,
          message:
            'AI Engine did not respond within 15 seconds. The stream may be unreachable.',
          resolution: null,
          fps: null,
        });
      }, 15_000);

      gateway.streamTestBus.once(
        requestId,
        (data: StreamTestGatewayPayload) => {
          clearTimeout(timeout);
          resolve({
            ok: Boolean(data?.ok),
            message: data?.ok
              ? 'Connection successful.'
              : 'Stream verification failed. Check the camera configuration and connectivity.',
            resolution: data?.resolution ?? null,
            fps: data?.fps ?? null,
          });
        },
      );

      // The probe URL can contain credentials; deliver only to authenticated engines.
      gateway.emitToAiEngines('test_stream', {
        request_id: requestId,
        rtsp_url: url,
      });
    });

    return result;
  }
}
