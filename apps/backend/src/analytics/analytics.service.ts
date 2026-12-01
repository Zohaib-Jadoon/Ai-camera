import { Inject, Injectable, Logger } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

const SUMMARY_CACHE_KEY = 'analytics:summary';
const CAMERAS_CACHE_KEY = 'analytics:cameras';
const MAX_TRACKED_CACHE_KEYS = 500;

interface TrendAggregateRow {
  bucket: string;
  count: number;
  persons: number;
  vehicles: number;
}

const BUCKET_SPEC = {
  hour: { trunc: 'hour', format: 'YYYY-MM-DD HH24:00' },
  day: { trunc: 'day', format: 'YYYY-MM-DD' },
  week: { trunc: 'week', format: 'YYYY-MM-DD' },
} as const;

@Injectable()
export class AnalyticsService {
  private readonly logger = new Logger(AnalyticsService.name);
  private readonly trackedTrendKeys = new Set<string>([
    'analytics:hourly:24',
    'analytics:daily:7',
    'analytics:weekly:4',
  ]);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  private clampLookback(
    value: number,
    fallback: number,
    min: number,
    max: number,
  ): number {
    if (!Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(Math.trunc(value), max));
  }

  private trackCacheKey(key: string): void {
    if (
      this.trackedTrendKeys.size >= MAX_TRACKED_CACHE_KEYS &&
      !this.trackedTrendKeys.has(key)
    ) {
      const oldest = this.trackedTrendKeys.values().next();
      if (!oldest.done) this.trackedTrendKeys.delete(oldest.value);
    }
    this.trackedTrendKeys.add(key);
  }

  private async setCached(
    key: string,
    value: unknown,
    ttlMs: number,
  ): Promise<void> {
    this.trackCacheKey(key);
    await this.cache.set(key, value, ttlMs);
  }

  async invalidateCache(): Promise<void> {
    const keys = new Set<string>([
      SUMMARY_CACHE_KEY,
      CAMERAS_CACHE_KEY,
      'analytics:hourly',
      'analytics:daily',
      'analytics:weekly',
      ...this.trackedTrendKeys,
    ]);
    await Promise.all([...keys].map((key) => this.cache.del(key)));
    this.logger.debug('Analytics cache invalidated');
  }

  async getSummary() {
    const cached = await this.cache.get(SUMMARY_CACHE_KEY);
    if (cached) return cached;

    const [
      totalDetections,
      byType,
      totalAlerts,
      activeAlerts,
      cameras,
      totalFaceEvents,
      knownFaces,
    ] = await Promise.all([
      this.prisma.detection.count(),
      this.prisma.detection.groupBy({
        by: ['object_type'],
        _count: { id: true },
        orderBy: { _count: { id: 'desc' } },
      }),
      this.prisma.alert.count(),
      this.prisma.alert.count({ where: { status: 'PENDING' } }),
      this.prisma.camera.findMany({ select: { id: true, status: true } }),
      this.prisma.faceEvent.count(),
      this.prisma.faceEvent.count({ where: { NOT: { person_id: null } } }),
    ]);

    const result = {
      totalDetections,
      byType: byType.map((b) => ({ type: b.object_type, count: b._count.id })),
      totalAlerts,
      activeAlerts,
      totalCameras: cameras.length,
      onlineCameras: cameras.filter((c) => c.status === 'ONLINE').length,
      totalFaceEvents,
      knownFaces,
      unknownFaces: totalFaceEvents - knownFaces,
    };

    await this.cache.set(SUMMARY_CACHE_KEY, result, 30_000);
    return result;
  }

  async getDetectionStats() {
    const total = await this.prisma.detection.count();
    const byType = await this.prisma.detection.groupBy({
      by: ['object_type'],
      _count: { id: true },
      orderBy: { _count: { id: 'desc' } },
    });
    return {
      total,
      byType: byType.map((b) => ({ type: b.object_type, count: b._count.id })),
    };
  }

  private async queryBucketedTrend(
    granularity: keyof typeof BUCKET_SPEC,
    since: Date,
  ): Promise<TrendAggregateRow[]> {
    const spec = BUCKET_SPEC[granularity];
    const truncLiteral = Prisma.raw(`'${spec.trunc}'`);
    const formatLiteral = Prisma.raw(`'${spec.format}'`);
    return this.prisma.$queryRaw<TrendAggregateRow[]>`
      SELECT
        to_char(date_trunc(${truncLiteral}, "timestamp" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', ${formatLiteral}) AS bucket,
        COUNT(*)::int AS count,
        COUNT(*) FILTER (WHERE "object_type" = 'person')::int AS persons,
        COUNT(*) FILTER (WHERE "object_type" IN ('car', 'truck', 'bus', 'motorcycle'))::int AS vehicles
      FROM "Detection"
      WHERE "timestamp" >= ${since}
      GROUP BY 1
      ORDER BY 1 ASC
    `;
  }

  private utcHourKey(date: Date): string {
    return `${date.toISOString().slice(0, 13).replace('T', ' ')}:00`;
  }

  private utcDayKey(date: Date): string {
    return date.toISOString().slice(0, 10);
  }

  private utcMondayDate(date: Date): Date {
    const d = new Date(
      Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
    );
    const day = d.getUTCDay();
    const diff = day === 0 ? -6 : 1 - day;
    d.setUTCDate(d.getUTCDate() + diff);
    return d;
  }

  async getHourlyTrend(hours = 24) {
    const boundedHours = this.clampLookback(hours, 24, 1, 168);
    const cacheKey = `analytics:hourly:${boundedHours}`;
    const cached = await this.cache.get(cacheKey);
    if (cached) return cached;

    const now = new Date();
    const currentHourMs = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      now.getUTCHours(),
      0,
      0,
      0,
    );
    const since = new Date(currentHourMs - (boundedHours - 1) * 3_600_000);
    const rows = await this.queryBucketedTrend('hour', since);

    const hourMap = new Map<
      string,
      { hour: string; count: number; persons: number; vehicles: number }
    >();
    for (let h = 0; h < boundedHours; h++) {
      const bucketKey = this.utcHourKey(
        new Date(since.getTime() + h * 3_600_000),
      );
      hourMap.set(bucketKey, {
        hour: bucketKey,
        count: 0,
        persons: 0,
        vehicles: 0,
      });
    }

    for (const row of rows) {
      const entry = hourMap.get(row.bucket);
      if (entry) {
        entry.count = Number(row.count) || 0;
        entry.persons = Number(row.persons) || 0;
        entry.vehicles = Number(row.vehicles) || 0;
      }
    }

    const result = Array.from(hourMap.values());
    await this.setCached(cacheKey, result, 60_000);
    return result;
  }

  async getDailyTrend(days = 7) {
    const boundedDays = this.clampLookback(days, 7, 1, 365);
    const cacheKey = `analytics:daily:${boundedDays}`;
    const cached = await this.cache.get(cacheKey);
    if (cached) return cached;

    const now = new Date();
    const currentDayMs = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      0,
      0,
      0,
      0,
    );
    const since = new Date(currentDayMs - (boundedDays - 1) * 86_400_000);
    const rows = await this.queryBucketedTrend('day', since);

    const dayMap = new Map<
      string,
      { day: string; count: number; persons: number; vehicles: number }
    >();
    for (let d = 0; d < boundedDays; d++) {
      const bucketKey = this.utcDayKey(
        new Date(since.getTime() + d * 86_400_000),
      );
      dayMap.set(bucketKey, {
        day: bucketKey,
        count: 0,
        persons: 0,
        vehicles: 0,
      });
    }

    for (const row of rows) {
      const entry = dayMap.get(row.bucket);
      if (entry) {
        entry.count = Number(row.count) || 0;
        entry.persons = Number(row.persons) || 0;
        entry.vehicles = Number(row.vehicles) || 0;
      }
    }

    const result = Array.from(dayMap.values());
    await this.setCached(cacheKey, result, 3_600_000);
    return result;
  }

  async getWeeklyTrend(weeks = 4) {
    const boundedWeeks = this.clampLookback(weeks, 4, 1, 52);
    const cacheKey = `analytics:weekly:${boundedWeeks}`;
    const cached = await this.cache.get(cacheKey);
    if (cached) return cached;

    const currentMonday = this.utcMondayDate(new Date());
    const since = new Date(
      currentMonday.getTime() - (boundedWeeks - 1) * 7 * 86_400_000,
    );
    const rows = await this.queryBucketedTrend('week', since);

    const weekMap = new Map<
      string,
      { week: string; count: number; persons: number; vehicles: number }
    >();
    for (let w = 0; w < boundedWeeks; w++) {
      const bucketKey = this.utcDayKey(
        new Date(since.getTime() + w * 7 * 86_400_000),
      );
      weekMap.set(bucketKey, {
        week: bucketKey,
        count: 0,
        persons: 0,
        vehicles: 0,
      });
    }

    for (const row of rows) {
      const entry = weekMap.get(row.bucket);
      if (entry) {
        entry.count = Number(row.count) || 0;
        entry.persons = Number(row.persons) || 0;
        entry.vehicles = Number(row.vehicles) || 0;
      }
    }

    const result = Array.from(weekMap.values());
    await this.setCached(cacheKey, result, 3_600_000);
    return result;
  }

  async getCameraActivity() {
    const cached = await this.cache.get(CAMERAS_CACHE_KEY);
    if (cached) return cached;

    const activity = await this.prisma.detection.groupBy({
      by: ['camera_id'],
      _count: { id: true },
      orderBy: { _count: { id: 'desc' } },
    });

    if (activity.length === 0) {
      await this.cache.set(CAMERAS_CACHE_KEY, [], 60_000);
      return [];
    }

    const cameras = await this.prisma.camera.findMany({
      where: { id: { in: activity.map((a) => a.camera_id) } },
      select: { id: true, name: true, location: true },
    });
    const cameraMap = new Map(cameras.map((c) => [c.id, c]));

    const result = activity.map((a) => ({
      camera_id: a.camera_id,
      camera_name: cameraMap.get(a.camera_id)?.name ?? a.camera_id,
      location: cameraMap.get(a.camera_id)?.location ?? '',
      detections: a._count.id,
    }));

    await this.cache.set(CAMERAS_CACHE_KEY, result, 60_000);
    return result;
  }

  async getFaceRecognitionStats() {
    const [totalEvents, knownFaces] = await Promise.all([
      this.prisma.faceEvent.count(),
      this.prisma.faceEvent.count({ where: { NOT: { person_id: null } } }),
    ]);
    return {
      total: totalEvents,
      known: knownFaces,
      unknown: totalEvents - knownFaces,
      recognitionRate:
        totalEvents > 0 ? Math.round((knownFaces / totalEvents) * 100) : 0,
    };
  }
}
