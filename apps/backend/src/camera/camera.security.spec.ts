import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Camera } from '@prisma/client';
import { APP_VALIDATION_PIPE_OPTIONS } from '../common/pipes/validation-pipe.options';
import { CameraCredentials } from '../common/utils/camera-credentials';
import { EventsGateway } from '../events/events.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { CameraController } from './camera.controller';
import { CameraService } from './camera.service';
import { TestConnectionDto } from './dto/test-connection.dto';

describe('camera API credential redaction and safety', () => {
  const camera = {
    id: 'camera',
    rtsp_url: 'rtsp://user:private@camera.invalid/live?token=private',
    detect_url: 'rtsp://user:private@camera.invalid/sub',
    record_url: null,
  } as unknown as Camera;

  const mockControllerService = {
    findAll: jest.fn().mockResolvedValue([camera]),
    findUnhealthy: jest.fn().mockResolvedValue([camera]),
    findOne: jest.fn().mockResolvedValue(camera),
    create: jest.fn().mockResolvedValue(camera),
    update: jest.fn().mockResolvedValue(camera),
    remove: jest.fn().mockResolvedValue(camera),
  };
  const controller = new CameraController(
    mockControllerService as unknown as CameraService,
  );

  it.each(['ADMIN', 'SECURITY_OPERATOR', 'VIEWER'])(
    'does not expose stored credentials to %s',
    async () => {
      const responses = await Promise.all([
        controller.findAll(),
        controller.getHealth(),
        controller.findOne('camera'),
      ]);
      expect(JSON.stringify(responses)).not.toContain('private');
    },
  );

  it('also redacts mutation responses', async () => {
    const responses = await Promise.all([
      controller.create({
        name: 'Cam',
        rtsp_url: 'rtsp://cam.example.com/live',
      }),
      controller.update('camera', {}),
      controller.remove('camera'),
    ]);
    expect(JSON.stringify(responses)).not.toContain('private');
    expect(camera.rtsp_url).toContain('private');
  });

  it('lists and deletes cameras without calling decrypt(), surviving broken ciphertexts', async () => {
    const db = {
      camera: {
        findMany: jest.fn().mockResolvedValue([
          {
            ...camera,
            id: 'cam-broken',
            rtsp_url: 'v2:unknown-key:00:00:deadbeef',
            detect_url: 'v2:unknown-key:00:00:deadbeef',
            record_url: null,
          },
        ]),
        delete: jest.fn().mockResolvedValue({
          ...camera,
          id: 'cam-broken',
          rtsp_url: 'v2:unknown-key:00:00:deadbeef',
        }),
      },
    };
    const decryptSpy = jest.spyOn(CameraCredentials.prototype, 'decrypt');
    const config = new ConfigService({
      CAMERA_ENCRYPTION_KEY: 'a'.repeat(64),
      CAMERA_ENCRYPTION_KEY_ID: 'primary',
      JWT_SECRET: 'test-jwt-secret-value',
    });
    const service = new CameraService(db as unknown as PrismaService, config, {
      broadcastCameraSync: jest.fn().mockResolvedValue(undefined),
    } as unknown as EventsGateway);

    try {
      const listed = await service.findAll();
      expect(listed).toHaveLength(1);
      expect(listed[0].rtsp_url).toBe('[stream configured]');

      const removed = await service.remove('cam-broken');
      expect(removed.rtsp_url).toBe('[stream configured]');
      expect(decryptSpy).not.toHaveBeenCalled();
    } finally {
      decryptSpy.mockRestore();
    }
  });

  it('validates TestConnectionDto and blocks SSRF URLs before probing', async () => {
    const pipe = new ValidationPipe(APP_VALIDATION_PIPE_OPTIONS);
    await expect(
      pipe.transform(
        { rtsp_url: 'rtsp://127.0.0.1/live', extra: true },
        { type: 'body', metatype: TestConnectionDto },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    const config = new ConfigService({
      CAMERA_ENCRYPTION_KEY: 'a'.repeat(64),
      CAMERA_ENCRYPTION_KEY_ID: 'primary',
      JWT_SECRET: 'test-jwt-secret-value',
    });
    const service = new CameraService({} as PrismaService, config);
    await expect(
      service.testConnection('cam-1', 'rtsp://169.254.169.254/latest'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.create({
        name: 'SSRF',
        rtsp_url: 'rtsp://127.0.0.1:554/stream',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
