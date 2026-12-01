import {
  BadRequestException,
  ExecutionContext,
  INestApplication,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as dns from 'dns/promises';
import request from 'supertest';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { APP_VALIDATION_PIPE_OPTIONS } from '../common/pipes/validation-pipe.options';
import { PrismaService } from '../prisma/prisma.service';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

jest.mock('dns/promises', () => ({
  lookup: jest.fn(),
}));

describe('Webhooks security & SSRF protection', () => {
  let prisma: {
    webhookConfig: {
      create: jest.Mock;
      findMany: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
    };
  };
  let service: WebhooksService;

  beforeEach(() => {
    prisma = {
      webhookConfig: {
        create: jest.fn(),
        findMany: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
    };
    service = new WebhooksService(prisma as unknown as PrismaService);
    (dns.lookup as jest.Mock).mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('redacts raw HMAC secrets from create, list, detail, update, and delete responses', async () => {
    const stored = {
      id: 'wh-1',
      name: 'SOC Hook',
      url: 'https://hooks.example.com/alerts',
      events: ['alert.created'],
      secret: 'super-secret-signing-key',
      headers: null,
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    prisma.webhookConfig.create.mockResolvedValue(stored);
    prisma.webhookConfig.findMany.mockResolvedValue([stored]);
    prisma.webhookConfig.findUnique.mockResolvedValue(stored);
    prisma.webhookConfig.update.mockResolvedValue(stored);
    prisma.webhookConfig.delete.mockResolvedValue(stored);

    for (const res of [
      await service.create({
        name: stored.name,
        url: stored.url,
        events: stored.events,
        secret: stored.secret,
      }),
      (await service.findAll())[0],
      await service.findOne('wh-1'),
      await service.update('wh-1', { enabled: true }),
      await service.remove('wh-1'),
    ]) {
      expect(JSON.stringify(res)).not.toContain('super-secret-signing-key');
      expect(
        (res as unknown as Record<string, unknown>).secret,
      ).toBeUndefined();
      expect(res.has_secret).toBe(true);
      expect(res.secret_masked).toBe('••••••••');
    }
  });

  it('throws NotFoundException when webhook does not exist', async () => {
    prisma.webhookConfig.findUnique.mockResolvedValue(null);
    await expect(service.findOne('missing')).rejects.toThrow(NotFoundException);
    await expect(service.testWebhook('missing')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('rejects internal/SSRF URLs on create and DNS rebinding during dispatch/test', async () => {
    await expect(
      service.create({
        name: 'Local',
        url: 'http://127.0.0.1:8080/hook',
        events: ['alert.created'],
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.create({
        name: 'Metadata',
        url: 'http://169.254.169.254/latest/meta-data',
        events: ['alert.created'],
      }),
    ).rejects.toThrow(BadRequestException);

    const fetchSpy = jest.spyOn(global, 'fetch');
    (dns.lookup as jest.Mock).mockResolvedValue([
      { address: '10.0.0.5', family: 4 },
    ]);
    prisma.webhookConfig.findUnique.mockResolvedValue({
      id: 'wh-rebind',
      name: 'Rebind',
      url: 'https://rebind.example.com/hook',
      events: ['webhook.test'],
      secret: 'hmac-key',
      headers: null,
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const result = await service.testWebhook('wh-rebind');
    expect(result.success).toBe(false);
    expect(result.error).toContain('restricted');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('signs and delivers synthetic webhook.test payload on POST /webhooks/:id/test for ADMIN only', async () => {
    let role = 'SECURITY_OPERATOR';
    const module = await Test.createTestingModule({
      controllers: [WebhooksController],
      providers: [{ provide: WebhooksService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          context.switchToHttp().getRequest<{ user: unknown }>().user = {
            sub: 'u1',
            role,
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
      await request(server).get('/webhooks').expect(403);
      await request(server).get('/webhooks/wh-1').expect(403);
      await request(server).post('/webhooks/wh-1/test').expect(403);

      role = 'ADMIN';
      (dns.lookup as jest.Mock).mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
      ]);
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue({ ok: true, status: 202 } as Response);
      prisma.webhookConfig.findUnique.mockResolvedValue({
        id: 'wh-1',
        name: 'SOC Hook',
        url: 'https://hooks.example.com/alerts',
        events: ['alert.created'],
        secret: 'test-hmac-secret',
        headers: null,
        enabled: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const res = await request(server).post('/webhooks/wh-1/test').expect(200);
      expect(res.body).toEqual({ success: true, status: 202 });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [, init] = fetchSpy.mock.calls[0];
      expect(
        (init?.headers as Record<string, string>)['X-Webhook-Signature'],
      ).toMatch(/^sha256=[a-f0-9]{64}$/);
      expect((init?.headers as Record<string, string>)['X-Webhook-Event']).toBe(
        'webhook.test',
      );
    } finally {
      await app.close();
    }
  });
});
