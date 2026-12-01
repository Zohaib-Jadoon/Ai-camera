import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Alert, AlertSeverity, AlertStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AlertRulesService } from '../alert-rules/alert-rules.service';
import { AnalyticsService } from '../analytics/analytics.service';

type AlertStatusType = 'PENDING' | 'ACKNOWLEDGED' | 'RESOLVED';

const ACTIVE_COUNT_KEY = 'alerts:active_count';
/** Hard cap on alert list queries — prevents OOM on large tables */
const MAX_LIMIT = 500;
const SEVERITY_RANK: Record<AlertSeverity, number> = {
  LOW: 0,
  MEDIUM: 1,
  HIGH: 2,
  CRITICAL: 3,
};

@Injectable()
export class AlertsService {
  private readonly logger = new Logger(AlertsService.name);
  /** Default cooldown between identical alerts: 60 seconds */
  private readonly COOLDOWN_MS = 60_000;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    private readonly webhooksService: WebhooksService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly alertRulesService?: AlertRulesService,
    @Optional() private readonly analyticsService?: AnalyticsService,
  ) {}

  async findAll(status?: string, assigneeId?: string, limit = 100) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new BadRequestException('limit must be an integer >= 1');
    }
    const where: Prisma.AlertWhereInput = {};
    if (status !== undefined) {
      if (!Object.values(AlertStatus).includes(status as AlertStatus)) {
        throw new BadRequestException(
          'Invalid status. Must be one of: PENDING, ACKNOWLEDGED, RESOLVED',
        );
      }
      where.status = status as AlertStatus;
    }
    if (assigneeId) where.assignee_id = assigneeId;

    return this.prisma.alert.findMany({
      where,
      orderBy: { sent_at: 'desc' },
      take: Math.max(1, Math.min(limit, MAX_LIMIT)),
    });
  }

  async invalidateActiveCount() {
    await this.cache.del(ACTIVE_COUNT_KEY);
  }

  private async invalidateCaches() {
    await this.cache.del(ACTIVE_COUNT_KEY);
    if (this.analyticsService) {
      await this.analyticsService.invalidateCache();
      return;
    }
    await Promise.all([
      this.cache.del('analytics:summary'),
      this.cache.del('analytics:hourly:24'),
      this.cache.del('analytics:daily:7'),
      this.cache.del('analytics:weekly:4'),
      this.cache.del('analytics:cameras'),
    ]);
  }

  private calculateSeverity(
    objectType: string,
    ruleType?: string,
  ): AlertSeverity {
    const type = objectType.toLowerCase();
    if (
      [
        'knife',
        'scissors',
        'gun',
        'weapon',
        'handgun',
        'pistol',
        'rifle',
        'firearm',
        'sword',
        'axe',
        'bat',
        'baseball bat',
        'blade',
        'dagger',
        'machete',
        'fire',
        'flame',
        'smoke',
        'lighter',
        'fire_detected',
        'weapon_detected',
      ].some((k) => type.includes(k))
    ) {
      return AlertSeverity.CRITICAL;
    }

    if (type === 'person') {
      const rt = ruleType?.toLowerCase();
      if (rt === 'intrusion') return AlertSeverity.HIGH;
      if (rt === 'loitering') return AlertSeverity.MEDIUM;
      return AlertSeverity.MEDIUM;
    }

    if (['car', 'truck', 'bus'].includes(type)) {
      return AlertSeverity.LOW;
    }

    return AlertSeverity.MEDIUM;
  }

  private resolveAlertSeverity(data: {
    alert_type: string;
    object_type?: string;
    rule_type?: string;
    severity?: AlertSeverity;
  }): AlertSeverity {
    if (data.severity) return data.severity;
    if (data.object_type) {
      return this.calculateSeverity(data.object_type, data.rule_type);
    }
    const type = data.alert_type.toUpperCase();
    if (
      type.includes('INTRUSION') ||
      type.includes('FIRE') ||
      type.includes('SMOKE') ||
      type.includes('FALL') ||
      type.includes('FIGHT') ||
      type.includes('WEAPON')
    ) {
      return AlertSeverity.CRITICAL;
    }
    if (
      type.includes('PPE_VIOLATION') ||
      type.includes('WRONG_WAY') ||
      type.includes('SPEED_VIOLATION')
    ) {
      return AlertSeverity.HIGH;
    }
    if (type.includes('UNKNOWN_FACE') || type.includes('KNOWN_FACE')) {
      return AlertSeverity.LOW;
    }
    if (type.includes('CONGESTION')) {
      return type.includes('CRITICAL')
        ? AlertSeverity.HIGH
        : AlertSeverity.MEDIUM;
    }
    return AlertSeverity.MEDIUM;
  }

  private ruleHasWebhookAction(actions: unknown): boolean {
    if (!actions) return false;
    if (Array.isArray(actions)) return actions.includes('webhook');
    if (typeof actions === 'object') {
      return (actions as Record<string, unknown>).webhook === true;
    }
    return false;
  }

  private async notifyOperators(alert: Alert): Promise<void> {
    if (!this.notificationsService || !this.prisma.user?.findMany) return;
    try {
      const recipients = await this.prisma.user.findMany({
        where: {
          isActive: true,
          role: { in: ['ADMIN', 'SECURITY_OPERATOR'] },
        },
        select: { id: true },
      });
      const title = `${alert.severity} Alert: ${alert.alert_type}`;
      const message =
        alert.message ||
        `${alert.alert_type}${alert.camera_id ? ` on camera ${alert.camera_id}` : ''}`;
      await Promise.allSettled(
        recipients.map((user) =>
          this.notificationsService!.create(
            user.id,
            title,
            message,
            'alert',
            alert.id,
          ),
        ),
      );
    } catch {
      this.logger.warn(`Failed to create in-app notifications for ${alert.id}`);
    }
  }

  private async afterAlertCreated(
    alert: Alert,
    matchedRules: Awaited<ReturnType<AlertRulesService['evaluateRules']>>,
    isManual: boolean,
  ): Promise<void> {
    await this.invalidateCaches();
    await this.notifyOperators(alert);
    this.logger.log(`Alert created [${alert.alert_type}] id=${alert.id}`);

    // Unreviewed machine alerts stay in the operator dashboard unless an
    // explicitly configured AlertRule enables webhook delivery or a human created it.
    const shouldDispatchWebhook =
      isManual ||
      Boolean(
        matchedRules?.some((rule) => this.ruleHasWebhookAction(rule.actions)),
      );
    if (shouldDispatchWebhook) {
      await this.webhooksService
        .dispatch('alert.created', {
          id: alert.id,
          alert_type: alert.alert_type,
          severity: alert.severity,
          camera_id: alert.camera_id,
          zone_id: alert.zone_id,
          status: alert.status,
          sent_at: alert.sent_at,
        })
        .catch(() =>
          this.logger.warn(`Webhook alert.created failed for ${alert.id}`),
        );
    }
  }

  async create(data: {
    message?: string;
    event_id: string;
    alert_type: string;
    camera_id?: string;
    zone_id?: string;
    object_type?: string;
    rule_type?: string;
    person_id?: string;
    severity?: AlertSeverity;
    manual?: boolean;
  }) {
    let severity = this.resolveAlertSeverity(data);

    const matchedRules =
      (await this.alertRulesService
        ?.evaluateRules({
          camera_id: data.camera_id,
          zone_id: data.zone_id,
          object_type: data.object_type,
          alert_type: data.alert_type,
          severity,
          timestamp: new Date(),
        })
        .catch(() => null)) ?? null;

    if (matchedRules?.length && !data.severity) {
      for (const rule of matchedRules) {
        if (SEVERITY_RANK[rule.severity] > SEVERITY_RANK[severity]) {
          severity = rule.severity;
        }
      }
    }

    // ── Cooldown / deduplication (Redis-backed, survives restarts) ─────────
    const isIntrusion = data.alert_type === 'INTRUSION';
    const subjectScope =
      data.person_id ??
      (data.alert_type === 'KNOWN_FACE_ARRIVAL' ? data.rule_type : undefined);
    const cooldownKey = subjectScope
      ? `alert:cooldown:${data.camera_id || 'global'}:${data.zone_id || 'all'}:${data.alert_type}:${subjectScope}`
      : `alert:cooldown:${data.camera_id || 'global'}:${data.zone_id || 'all'}:${data.alert_type}`;

    const cached = await this.cache.get(cooldownKey);
    if (cached) {
      this.logger.debug(`Alert cooldown active for ${cooldownKey} — skipping`);
      return null;
    }
    const cooldownDuration = isIntrusion ? 5_000 : this.COOLDOWN_MS;
    await this.cache.set(cooldownKey, true, cooldownDuration);

    const validAlertData: Prisma.AlertUncheckedCreateInput = {
      event_id: data.event_id,
      alert_type: data.alert_type,
      severity,
      ...(data.message !== undefined ? { message: data.message } : {}),
      ...(data.camera_id !== undefined ? { camera_id: data.camera_id } : {}),
      ...(data.zone_id !== undefined ? { zone_id: data.zone_id } : {}),
    };

    try {
      const alert = await this.prisma.alert.create({ data: validAlertData });
      await this.afterAlertCreated(alert, matchedRules, Boolean(data.manual));
      return alert;
    } catch (err: any) {
      const prismaCode = (err as { code?: string } | undefined)?.code;
      if (prismaCode === 'P2003' && validAlertData.camera_id) {
        // Camera was deleted mid-flight; retry without camera FK while keeping valid columns only.
        this.logger.warn(
          `camera_id=${validAlertData.camera_id} not found — creating alert with camera_id=null`,
        );
        try {
          const alert = await this.prisma.alert.create({
            data: { ...validAlertData, camera_id: null },
          });
          await this.afterAlertCreated(
            alert,
            matchedRules,
            Boolean(data.manual),
          );
          return alert;
        } catch (retryErr) {
          await this.cache.del(cooldownKey).catch(() => {});
          throw retryErr;
        }
      }
      await this.cache.del(cooldownKey).catch(() => {});
      throw err;
    }
  }

  async createFromDetection(detection: {
    id: string;
    camera_id: string;
    object_type: string;
  }) {
    return this.create({
      event_id: detection.id,
      alert_type: `DETECTION_${detection.object_type.toUpperCase()}`,
      camera_id: detection.camera_id,
      object_type: detection.object_type,
    });
  }

  async assign(id: string, assigneeId: string) {
    const alert = await this.prisma.alert.update({
      where: { id },
      data: { assignee_id: assigneeId },
    });
    if (this.notificationsService) {
      await this.notificationsService
        .create(
          assigneeId,
          'Alert Assigned',
          `You were assigned ${alert.severity} alert: ${alert.alert_type}`,
          'alert',
          alert.id,
        )
        .catch(() =>
          this.logger.warn(
            `Failed to notify assignee ${assigneeId} for alert ${alert.id}`,
          ),
        );
    }
    return alert;
  }

  async updateStatus(id: string, status: AlertStatusType) {
    if (status === 'RESOLVED') {
      const existing = await this.prisma.alert.findUniqueOrThrow({
        where: { id },
      });
      if (existing.review_status === 'PENDING') {
        throw new BadRequestException(
          'Human review is required before resolution',
        );
      }
    }
    const validStatuses: AlertStatusType[] = [
      'PENDING',
      'ACKNOWLEDGED',
      'RESOLVED',
    ];
    if (!validStatuses.includes(status)) {
      throw new BadRequestException(
        `Invalid status: ${status}. Must be one of: ${validStatuses.join(', ')}`,
      );
    }
    const alert = await this.prisma.alert.update({
      where: { id },
      data: { status },
    });
    await this.invalidateCaches();
    if (status === 'ACKNOWLEDGED') {
      await this.webhooksService
        .dispatch('alert.acknowledged', {
          id: alert.id,
          alert_type: alert.alert_type,
          severity: alert.severity,
          camera_id: alert.camera_id,
          status: alert.status,
          sent_at: alert.sent_at,
        })
        .catch(() =>
          this.logger.warn(`Webhook alert.acknowledged failed for ${alert.id}`),
        );
    }
    return alert;
  }

  async getActiveCount(): Promise<number> {
    const cached = await this.cache.get<number>(ACTIVE_COUNT_KEY);
    if (cached !== undefined && cached !== null) return cached;

    const count = await this.prisma.alert.count({
      where: { status: 'PENDING' },
    });
    await this.cache.set(ACTIVE_COUNT_KEY, count, 10_000);
    return count;
  }

  async review(
    id: string,
    verdict: 'CONFIRMED' | 'DISMISSED',
    note: string,
    reviewer: string,
  ) {
    if (
      !['CONFIRMED', 'DISMISSED'].includes(verdict) ||
      !reviewer ||
      note.trim().length < 3
    ) {
      throw new BadRequestException(
        'A reviewer, verdict and explanation are required',
      );
    }
    const result = await this.prisma.alert.updateMany({
      where: { id, review_status: 'PENDING' },
      data: {
        review_status: verdict,
        reviewed_by: reviewer,
        reviewed_at: new Date(),
        review_note: note.trim(),
      },
    });
    if (result.count !== 1) {
      throw new ConflictException(
        'Alert was already reviewed or does not exist',
      );
    }
    const alert = await this.prisma.alert.findUniqueOrThrow({ where: { id } });
    if (verdict === 'CONFIRMED') {
      await this.webhooksService
        .dispatch('alert.reviewed', {
          id,
          alert_type: alert.alert_type,
          severity: alert.severity,
          camera_id: alert.camera_id,
          review_status: verdict,
          reviewed_by: reviewer,
        })
        .catch(() =>
          this.logger.warn('Review saved; external delivery failed'),
        );
    }
    return alert;
  }
}
