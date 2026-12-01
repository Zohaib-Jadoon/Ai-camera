import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { APP_VALIDATION_PIPE_OPTIONS } from '../common/pipes/validation-pipe.options';
import { IBroadcastGateway } from '../events/events.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { CameraGroupsService } from './camera-groups.service';
import { CreateCameraGroupDto } from './dto/create-camera-group.dto';

interface MockGroupTx {
  cameraGroup: {
    create: jest.Mock;
    findUnique: jest.Mock;
    findUniqueOrThrow: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
  };
  camera: {
    findMany: jest.Mock;
    updateMany: jest.Mock;
  };
  $transaction: jest.Mock;
}

describe('CameraGroupsService transactional integrity and validation', () => {
  let db: MockGroupTx;
  let gateway: { broadcastCameraSync: jest.Mock };
  let service: CameraGroupsService;

  const cam1 = '11111111-1111-4111-8111-111111111111';
  const cam2 = '22222222-2222-4222-8222-222222222222';

  beforeEach(() => {
    db = {
      cameraGroup: {
        create: jest.fn().mockResolvedValue({ id: 'group-1', name: 'Lobby' }),
        findUnique: jest.fn().mockResolvedValue({ id: 'group-1' }),
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ id: 'group-1', name: 'Lobby', cameras: [] }),
        update: jest.fn().mockResolvedValue({ id: 'group-1', name: 'Lobby' }),
        delete: jest.fn().mockResolvedValue({ id: 'group-1' }),
      },
      camera: {
        findMany: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn((fn: (tx: MockGroupTx) => unknown) => fn(db)),
    };
    gateway = {
      broadcastCameraSync: jest.fn().mockResolvedValue(undefined),
    };
    service = new CameraGroupsService(
      db as unknown as PrismaService,
      gateway as unknown as IBroadcastGateway,
    );
  });

  it('rejects non-UUID cameraIds and oversized names via DTO validation', async () => {
    const pipe = new ValidationPipe(APP_VALIDATION_PIPE_OPTIONS);
    await expect(
      pipe.transform(
        { name: 'Lobby', cameraIds: ['not-a-uuid'] },
        { type: 'body', metatype: CreateCameraGroupDto },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      pipe.transform(
        { name: 'x'.repeat(121) },
        { type: 'body', metatype: CreateCameraGroupDto },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rolls back create and skips gateway sync when any cameraId does not exist', async () => {
    db.camera.findMany.mockResolvedValue([{ id: cam1 }]);
    await expect(
      service.create({ name: 'Lobby', cameraIds: [cam1, cam2] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.camera.updateMany).not.toHaveBeenCalled();
    expect(gateway.broadcastCameraSync).not.toHaveBeenCalled();
  });

  it('preserves movement_role on staying cameras, resets on removed cameras, and broadcasts sync', async () => {
    db.camera.findMany.mockResolvedValue([{ id: cam1 }]);
    await service.update('group-1', { cameraIds: [cam1] });

    expect(db.camera.updateMany).toHaveBeenNthCalledWith(1, {
      where: { group_id: 'group-1', id: { notIn: [cam1] } },
      data: { group_id: null, movement_role: 'OFF' },
    });
    expect(db.camera.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: { in: [cam1] },
        OR: [{ group_id: null }, { group_id: { not: 'group-1' } }],
      },
      data: { group_id: 'group-1', movement_role: 'OFF' },
    });
    expect(gateway.broadcastCameraSync).toHaveBeenCalledTimes(1);
  });
});
