import { PrismaService } from './prisma/prisma.service';
import { ReadinessController } from './readiness.controller';

describe('Database readiness', () => {
  it('reports database outages as unavailable, not healthy', async () => {
    const controller = new ReadinessController({
      $queryRaw: jest.fn().mockRejectedValue(new Error('offline')),
    } as unknown as PrismaService);
    await expect(controller.ready()).rejects.toThrow('Not ready');
  });

  it('reports readiness when all required tables and migration columns exist', async () => {
    const $queryRaw = jest.fn().mockResolvedValue([]);
    const controller = new ReadinessController({
      $queryRaw,
    } as unknown as PrismaService);
    await expect(controller.ready()).resolves.toEqual({ status: 'ready' });
    expect($queryRaw).toHaveBeenCalledTimes(6);
    const sqlFragments = ($queryRaw.mock.calls as [TemplateStringsArray][]).map(
      ([strings]) => strings.join(''),
    );
    expect(sqlFragments).toEqual(
      expect.arrayContaining([
        expect.stringContaining('"Recording"'),
        expect.stringContaining('"Alert"'),
        expect.stringContaining('"AttendanceRecord"'),
        expect.stringContaining('"PersonRoomState"'),
        expect.stringContaining('"PersonRoomMovement"'),
        expect.stringContaining('"PersonCountSample"'),
      ]),
    );
  });

  it('fails readiness when any migrated table check rejects', async () => {
    const $queryRaw = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('missing AttendanceRecord'));
    const controller = new ReadinessController({
      $queryRaw,
    } as unknown as PrismaService);
    await expect(controller.ready()).rejects.toThrow('Not ready');
  });
});
