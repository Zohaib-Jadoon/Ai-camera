import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
} from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AuditInterceptor } from './audit.interceptor';
import { AuditLogEntry, AuditService } from './audit.service';

describe('AuditInterceptor mutation and error auditing', () => {
  let auditLog: jest.Mock<Promise<void>, [AuditLogEntry]>;
  let interceptor: AuditInterceptor;

  class CamerasController {}

  const makeContext = (
    method: string,
    body: Record<string, unknown> = {},
    id = 'res-1',
  ): ExecutionContext =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({
          method,
          path: `/api/cameras/${id}`,
          ip: '203.0.113.5',
          params: { id },
          user: { sub: 'user-1' },
          body,
        }),
      }),
      getClass: () => CamerasController,
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    auditLog = jest
      .fn<Promise<void>, [AuditLogEntry]>()
      .mockResolvedValue(undefined);
    interceptor = new AuditInterceptor({
      log: auditLog,
    } as unknown as AuditService);
  });

  it('records PUT mutations and strips sensitive keys from request details', async () => {
    const next: CallHandler = {
      handle: () => of({ id: 'cam-1', name: 'Gate Cam' }),
    };

    await lastValueFrom(
      interceptor.intercept(
        makeContext('PUT', {
          name: 'Gate Cam',
          password: 'secret-password',
          token: 'secret-token',
          rtsp_url: 'rtsp://admin:pass@cam.example.com/live',
          embedding: [0.1, 0.2],
          nested: { refresh_token: 'rt-1', label: 'ok' },
        }),
        next,
      ),
    );

    expect(auditLog).toHaveBeenCalledTimes(1);
    const entry = auditLog.mock.calls[0][0];
    expect(entry.action).toBe('cameras.updated');
    expect(entry.resource).toBe('Cameras');
    expect(entry.resource_id).toBe('cam-1');
    const serialized = JSON.stringify(entry.details);
    expect(serialized).not.toContain('secret-password');
    expect(serialized).not.toContain('secret-token');
    expect(serialized).not.toContain('rtsp://admin:pass');
    expect(serialized).not.toContain('embedding');
    expect(serialized).not.toContain('refresh_token');
    expect(serialized).toContain('Gate Cam');
    expect(serialized).toContain('"label":"ok"');
  });

  it('records failed mutation attempts while preserving the thrown exception', async () => {
    const next: CallHandler = {
      handle: () =>
        throwError(
          () =>
            new BadRequestException(
              'Failed connecting to rtsp://admin:topsecret@cam.example.com/stream',
            ),
        ),
    };

    await expect(
      lastValueFrom(
        interceptor.intercept(
          makeContext('POST', { name: 'Bad Cam', password: 'secret' }),
          next,
        ),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(auditLog).toHaveBeenCalledTimes(1);
    const entry = auditLog.mock.calls[0][0];
    const details = entry.details as {
      outcome: string;
      statusCode: number;
      error: string;
    };
    expect(entry.action).toBe('cameras.created.failed');
    expect(details.outcome).toBe('failed');
    expect(details.statusCode).toBe(400);
    expect(details.error).not.toContain('topsecret');
    expect(JSON.stringify(details)).not.toContain('secret');
  });

  it('does not record GET requests', async () => {
    const next: CallHandler = { handle: () => of([{ id: 'cam-1' }]) };
    await lastValueFrom(interceptor.intercept(makeContext('GET'), next));
    expect(auditLog).not.toHaveBeenCalled();
  });
});
