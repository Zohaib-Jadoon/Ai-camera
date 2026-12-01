import {
  BadRequestException,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import { APP_VALIDATION_PIPE_OPTIONS } from '../common/pipes/validation-pipe.options';
import { IBroadcastGateway } from '../events/events.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { CreateZoneDto } from './dto/create-zone.dto';
import { ZoneService } from './zone.service';

describe('Zone validation and multi-camera sync', () => {
  const pipe = new ValidationPipe(APP_VALIDATION_PIPE_OPTIONS);
  const cam1 = '11111111-1111-4111-8111-111111111111';
  const cam2 = '22222222-2222-4222-8222-222222222222';

  it('enforces normalized polygons >= 3 points, valid rule_type, and UUID camera_id', async () => {
    await expect(
      pipe.transform(
        {
          camera_id: cam1,
          rule_type: 'intrusion',
          polygon_points: [
            [0.1, 0.1],
            [0.5, 0.5],
          ],
        },
        { type: 'body', metatype: CreateZoneDto },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      pipe.transform(
        {
          camera_id: cam1,
          rule_type: 'intrusion',
          polygon_points: [
            [0.1, 0.1],
            [1.5, 0.1],
            [0.5, 0.9],
          ],
        },
        { type: 'body', metatype: CreateZoneDto },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      pipe.transform(
        {
          camera_id: 'not-uuid',
          rule_type: 'invalid_rule',
          polygon_points: [
            [0.1, 0.1],
            [0.9, 0.1],
            [0.5, 0.9],
          ],
        },
        { type: 'body', metatype: CreateZoneDto },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('syncs both old and new cameras when camera_id changes during zone update', async () => {
    const db = {
      zone: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'zone-1', camera_id: cam1 }),
        update: jest.fn().mockResolvedValue({ id: 'zone-1', camera_id: cam2 }),
      },
    };
    const gateway = {
      broadcastZoneSync: jest.fn().mockResolvedValue(undefined),
    };
    const service = new ZoneService(
      db as unknown as PrismaService,
      gateway as unknown as IBroadcastGateway,
    );

    await service.update('zone-1', { camera_id: cam2 });
    expect(gateway.broadcastZoneSync).toHaveBeenCalledTimes(2);
    expect(gateway.broadcastZoneSync).toHaveBeenCalledWith(cam2);
    expect(gateway.broadcastZoneSync).toHaveBeenCalledWith(cam1);

    db.zone.findUnique.mockResolvedValueOnce(null);
    await expect(
      service.update('missing', { name: 'Gate' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
