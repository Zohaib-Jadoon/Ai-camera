import { BadRequestException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { ROLES_KEY } from '../auth/roles.decorator';
import { EventsGateway } from '../events/events.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { PrivacyMaskController } from './privacy-mask.controller';
import { PrivacyMaskService } from './privacy-mask.service';

describe('privacy mask updates', () => {
  let service: PrivacyMaskService;
  let db: {
    privacyMask: {
      create: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
      findUnique: jest.Mock;
    };
  };
  let gateway: { broadcastCameraSync: jest.Mock };
  const mask = { camera_id: 'camera', x: 0.1, y: 0.1, width: 0.2, height: 0.2 };

  beforeEach(() => {
    db = {
      privacyMask: {
        create: jest.fn().mockResolvedValue(mask),
        update: jest.fn().mockResolvedValue(mask),
        delete: jest.fn().mockResolvedValue(mask),
        findUnique: jest.fn().mockResolvedValue(mask),
      },
    };
    gateway = { broadcastCameraSync: jest.fn().mockResolvedValue(undefined) };
    service = new PrivacyMaskService(
      db as unknown as PrismaService,
      gateway as unknown as EventsGateway,
    );
  });

  it('synchronizes every successful mutation to active engines', async () => {
    await service.create(mask);
    await service.update('mask', { x: 0.2 });
    await service.remove('mask');
    expect(gateway.broadcastCameraSync).toHaveBeenCalledTimes(3);
  });

  it('rejects out-of-frame masks before writing', async () => {
    await expect(service.create({ ...mask, x: 0.9 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(db.privacyMask.create).not.toHaveBeenCalled();
    expect(gateway.broadcastCameraSync).not.toHaveBeenCalled();
  });

  it('validates partial updates against persisted bounds', async () => {
    await expect(service.update('mask', { width: 1 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(db.privacyMask.update).not.toHaveBeenCalled();
  });

  it('restricts DELETE privacy-masks/:id to ADMIN role', () => {
    const reflector = new Reflector();
    const removeHandler = Object.getOwnPropertyDescriptor(
      PrivacyMaskController.prototype,
      'remove',
    )?.value as (...args: unknown[]) => unknown;
    const roles = reflector.get<Role[]>(ROLES_KEY, removeHandler);
    expect(roles).toEqual([Role.ADMIN]);
  });
});
