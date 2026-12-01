import { PrismaService } from '../prisma/prisma.service';
import { AnalyticsService } from './analytics.service';

describe('AnalyticsService SQL aggregation & cache invalidation', () => {
  let prisma: {
    $queryRaw: jest.Mock;
    detection: { groupBy: jest.Mock; count: jest.Mock };
    camera: { findMany: jest.Mock };
    alert: { count: jest.Mock };
    faceEvent: { count: jest.Mock };
  };
  let store: Map<string, unknown>;
  let cache: { get: jest.Mock; set: jest.Mock; del: jest.Mock };
  let service: AnalyticsService;

  beforeEach(() => {
    store = new Map();
    prisma = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      detection: {
        groupBy: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      camera: { findMany: jest.fn().mockResolvedValue([]) },
      alert: { count: jest.fn().mockResolvedValue(0) },
      faceEvent: { count: jest.fn().mockResolvedValue(0) },
    };
    cache = {
      get: jest.fn((key: string) => Promise.resolve(store.get(key))),
      set: jest.fn((key: string, value: unknown) => {
        store.set(key, value);
        return Promise.resolve();
      }),
      del: jest.fn((key: string) => {
        store.delete(key);
        return Promise.resolve();
      }),
    };
    service = new AnalyticsService(
      prisma as unknown as PrismaService,
      cache as never,
    );
  });

  it('bounds lookbacks and caches under parameter-scoped keys that invalidate cleanly', async () => {
    const hourly = await service.getHourlyTrend(500);
    expect(hourly).toHaveLength(168);
    expect(store.has('analytics:hourly:168')).toBe(true);

    const daily = await service.getDailyTrend(999);
    expect(daily).toHaveLength(365);
    expect(store.has('analytics:daily:365')).toBe(true);

    const weekly = await service.getWeeklyTrend(100);
    expect(weekly).toHaveLength(52);
    expect(store.has('analytics:weekly:52')).toBe(true);

    prisma.detection.groupBy.mockResolvedValue([
      { camera_id: 'cam-1', _count: { id: 12 } },
    ]);
    prisma.camera.findMany.mockResolvedValue([
      { id: 'cam-1', name: 'Gate', location: 'North' },
    ]);
    const cameras = await service.getCameraActivity();
    expect(cameras).toEqual([
      {
        camera_id: 'cam-1',
        camera_name: 'Gate',
        location: 'North',
        detections: 12,
      },
    ]);
    expect(store.has('analytics:cameras')).toBe(true);

    await service.invalidateCache();
    expect(store.has('analytics:hourly:168')).toBe(false);
    expect(store.has('analytics:daily:365')).toBe(false);
    expect(store.has('analytics:weekly:52')).toBe(false);
    expect(store.has('analytics:cameras')).toBe(false);
  });

  it('aggregates weekly trends using UTC Monday buckets from $queryRaw', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-16T12:00:00Z'));
    try {
      prisma.$queryRaw.mockResolvedValue([
        { bucket: '2026-09-14', count: 10, persons: 7, vehicles: 3 },
      ]);
      const result = (await service.getWeeklyTrend(2)) as Array<{
        week: string;
        count: number;
        persons: number;
        vehicles: number;
      }>;
      expect(result).toEqual([
        { week: '2026-09-07', count: 0, persons: 0, vehicles: 0 },
        { week: '2026-09-14', count: 10, persons: 7, vehicles: 3 },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });
});
