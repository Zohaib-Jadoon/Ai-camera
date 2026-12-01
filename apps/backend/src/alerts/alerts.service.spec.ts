import {
  ExecutionContext,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AlertRulesService } from '../alert-rules/alert-rules.service';
import { AnalyticsService } from '../analytics/analytics.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { APP_VALIDATION_PIPE_OPTIONS } from '../common/pipes/validation-pipe.options';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { AlertsController } from './alerts.controller';
import { AlertsService } from './alerts.service';

describe('AlertsService & AlertsController', () => {
  let prisma: {
    alert: {
      create: jest.Mock;
      findMany: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      count: jest.Mock;
    };
    user: { findMany: jest.Mock };
  };
  let cacheStore: Map<string, unknown>;
  let cache: { get: jest.Mock; set: jest.Mock; del: jest.Mock };
  let webhooks: { dispatch: jest.Mock };
  let notifications: { create: jest.Mock };
  let alertRules: { evaluateRules: jest.Mock };
  let analytics: { invalidateCache: jest.Mock };
  let service: AlertsService;

  beforeEach(() => {
    cacheStore = new Map();
    prisma = {
      alert: {
        create: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
        updateMany: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([{ id: 'op-1' }]),
      },
    };
    cache = {
      get: jest.fn((key: string) => Promise.resolve(cacheStore.get(key))),
      set: jest.fn((key: string, val: unknown) => {
        cacheStore.set(key, val);
        return Promise.resolve();
      }),
      del: jest.fn((key: string) => {
        cacheStore.delete(key);
        return Promise.resolve();
      }),
    };
    webhooks = { dispatch: jest.fn().mockResolvedValue(undefined) };
    notifications = { create: jest.fn().mockResolvedValue({ id: 'notif-1' }) };
    alertRules = { evaluateRules: jest.fn().mockResolvedValue(null) };
    analytics = { invalidateCache: jest.fn().mockResolvedValue(undefined) };

    service = new AlertsService(
      prisma as unknown as PrismaService,
      cache as never,
      webhooks as unknown as WebhooksService,
      notifications as unknown as NotificationsService,
      alertRules as unknown as AlertRulesService,
      analytics as unknown as AnalyticsService,
    );
  });

  it('retries P2003 foreign-key failure with camera_id=null and strips non-Prisma fields', async () => {
    prisma.alert.create
      .mockRejectedValueOnce({ code: 'P2003' })
      .mockResolvedValueOnce({
        id: 'alert-1',
        alert_type: 'INTRUSION',
        severity: 'CRITICAL',
        camera_id: null,
        zone_id: 'zone-1',
        status: 'PENDING',
        sent_at: new Date(),
      });

    const created = await service.create({
      event_id: 'evt-1',
      alert_type: 'INTRUSION',
      camera_id: 'deleted-cam',
      zone_id: 'zone-1',
      object_type: 'person',
      rule_type: 'intrusion',
      person_id: 'p-1',
    });

    expect(created?.id).toBe('alert-1');
    expect(prisma.alert.create).toHaveBeenCalledTimes(2);
    const retryCall = prisma.alert.create.mock.calls[1] as [
      { data: Record<string, unknown> },
    ];
    const retryData = retryCall[0].data;
    expect(retryData.camera_id).toBeNull();
    expect(retryData.object_type).toBeUndefined();
    expect(retryData.rule_type).toBeUndefined();
    expect(retryData.person_id).toBeUndefined();
    expect(notifications.create).toHaveBeenCalledTimes(1);
    expect(analytics.invalidateCache).toHaveBeenCalledTimes(1);
  });

  it('scopes KNOWN_FACE_ARRIVAL cooldown per person_id so distinct people are not suppressed', async () => {
    prisma.alert.create.mockImplementation(
      (args: { data: Record<string, unknown> }) =>
        Promise.resolve({
          id: `alert-${String(args.data.event_id)}`,
          ...args.data,
          status: 'PENDING',
          sent_at: new Date(),
        }),
    );

    const alice = await service.create({
      event_id: 'face-alice',
      alert_type: 'KNOWN_FACE_ARRIVAL',
      camera_id: 'cam-1',
      object_type: 'KNOWN_FACE',
      rule_type: 'Alice',
      person_id: 'person-alice',
    });
    const bob = await service.create({
      event_id: 'face-bob',
      alert_type: 'KNOWN_FACE_ARRIVAL',
      camera_id: 'cam-1',
      object_type: 'KNOWN_FACE',
      rule_type: 'Bob',
      person_id: 'person-bob',
    });
    const aliceRepeat = await service.create({
      event_id: 'face-alice-2',
      alert_type: 'KNOWN_FACE_ARRIVAL',
      camera_id: 'cam-1',
      object_type: 'KNOWN_FACE',
      rule_type: 'Alice',
      person_id: 'person-alice',
    });

    expect(alice).not.toBeNull();
    expect(bob).not.toBeNull();
    expect(aliceRepeat).toBeNull();
  });

  it('dispatches alert.created when matching AlertRule enables webhook and notifies on assign & acknowledge', async () => {
    alertRules.evaluateRules.mockResolvedValue([
      { id: 'rule-1', severity: 'HIGH', actions: { webhook: true } },
    ]);
    prisma.alert.create.mockResolvedValue({
      id: 'alert-1',
      alert_type: 'INTRUSION',
      severity: 'HIGH',
      camera_id: 'cam-1',
      zone_id: 'z-1',
      status: 'PENDING',
      sent_at: new Date(),
    });

    await service.create({
      event_id: 'evt-rule',
      alert_type: 'INTRUSION',
      camera_id: 'cam-1',
      zone_id: 'z-1',
    });
    expect(webhooks.dispatch).toHaveBeenCalledWith(
      'alert.created',
      expect.objectContaining({ id: 'alert-1' }),
    );

    prisma.alert.update.mockResolvedValue({
      id: 'alert-1',
      alert_type: 'INTRUSION',
      severity: 'HIGH',
      camera_id: 'cam-1',
      status: 'ACKNOWLEDGED',
      sent_at: new Date(),
    });
    await service.assign('alert-1', 'user-2');
    expect(notifications.create).toHaveBeenCalledWith(
      'user-2',
      'Alert Assigned',
      expect.stringContaining('INTRUSION'),
      'alert',
      'alert-1',
    );

    await service.updateStatus('alert-1', 'ACKNOWLEDGED');
    expect(webhooks.dispatch).toHaveBeenCalledWith(
      'alert.acknowledged',
      expect.objectContaining({ id: 'alert-1', status: 'ACKNOWLEDGED' }),
    );
  });

  it('validates GET /alerts query parameters strictly', async () => {
    const module = await Test.createTestingModule({
      controllers: [AlertsController],
      providers: [{ provide: AlertsService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(ctx: ExecutionContext) {
          ctx.switchToHttp().getRequest<{ user: unknown }>().user = {
            sub: 'admin',
            role: 'ADMIN',
          };
          return true;
        },
      })
      .compile();
    const app: INestApplication = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe(APP_VALIDATION_PIPE_OPTIONS));
    await app.init();

    const server = app.getHttpServer() as Parameters<typeof request>[0];
    try {
      await request(server).get('/alerts?limit=0').expect(400);
      await request(server).get('/alerts?limit=501').expect(400);
      await request(server).get('/alerts?status=BAD').expect(400);
      await request(server).get('/alerts?status=PENDING&limit=50').expect(200);
      expect(prisma.alert.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { status: 'PENDING' },
          take: 50,
        }),
      );
    } finally {
      await app.close();
    }
  });
});
