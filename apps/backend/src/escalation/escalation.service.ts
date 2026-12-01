import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Cron, CronExpression } from '@nestjs/schedule';
import { AlertSeverity } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { CreateEscalationPolicyDto } from './dto/create-escalation-policy.dto';
import { UpdateEscalationPolicyDto } from './dto/update-escalation-policy.dto';

const SEVERITY_RANK: Record<AlertSeverity, number> = {
  LOW: 0,
  MEDIUM: 1,
  HIGH: 2,
  CRITICAL: 3,
};

const ESCALATION_SENT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_LOCAL_DEDUP_ENTRIES = 5000;

@Injectable()
export class EscalationService {
  private readonly logger = new Logger(EscalationService.name);
  private running = false;
  private readonly localSentKeys = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly webhooksService?: WebhooksService,
    @Optional() @Inject(CACHE_MANAGER) private readonly cache?: Cache,
  ) {}

  async createPolicy(dto: CreateEscalationPolicyDto) {
    const { steps, ...data } = dto;
    return this.prisma.escalationPolicy.create({
      data: {
        ...data,
        steps: steps ? { create: steps } : undefined,
      },
      include: { steps: { orderBy: { step_number: 'asc' } } },
    });
  }

  async findAll() {
    return this.prisma.escalationPolicy.findMany({
      include: { steps: { orderBy: { step_number: 'asc' } } },
    });
  }

  async findOne(id: string) {
    const policy = await this.prisma.escalationPolicy.findUnique({
      where: { id },
      include: { steps: { orderBy: { step_number: 'asc' } } },
    });
    if (!policy) throw new NotFoundException('Escalation policy not found');
    return policy;
  }

  async update(id: string, dto: UpdateEscalationPolicyDto) {
    await this.findOne(id);
    const { steps, ...data } = dto;
    return this.prisma.escalationPolicy.update({
      where: { id },
      data: {
        ...data,
        steps: steps ? { deleteMany: {}, create: steps } : undefined,
      },
      include: { steps: { orderBy: { step_number: 'asc' } } },
    });
  }

  async remove(id: string) {
    await this.findOne(id);
    return this.prisma.escalationPolicy.delete({ where: { id } });
  }

  private async wasStepDispatched(key: string): Promise<boolean> {
    if (this.cache) {
      const cached = await this.cache.get<boolean>(key);
      if (cached) return true;
    }
    const expiresAt = this.localSentKeys.get(key);
    if (expiresAt !== undefined && expiresAt > Date.now()) {
      return true;
    }
    this.localSentKeys.delete(key);
    return false;
  }

  private async markStepDispatched(key: string): Promise<void> {
    if (this.localSentKeys.size >= MAX_LOCAL_DEDUP_ENTRIES) {
      const oldest = this.localSentKeys.keys().next();
      if (!oldest.done) this.localSentKeys.delete(oldest.value);
    }
    this.localSentKeys.set(key, Date.now() + ESCALATION_SENT_TTL_MS);
    if (this.cache) {
      await this.cache.set(key, true, ESCALATION_SENT_TTL_MS);
    }
  }

  /**
   * Single escalation dispatcher loop. Guarded against overlapping minute ticks
   * so slow SMTP/webhook deliveries never duplicate escalation steps.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async processEscalations(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.runEscalationCheck();
    } catch (err) {
      this.logger.error(
        `Escalation check failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.running = false;
    }
  }

  private async runEscalationCheck(): Promise<void> {
    const policies = await this.prisma.escalationPolicy.findMany({
      where: { enabled: true },
      include: { steps: { orderBy: { step_number: 'asc' } } },
    });
    if (!policies.length) return;

    const pendingAlerts = await this.prisma.alert.findMany({
      where: { status: 'PENDING' },
      orderBy: { sent_at: 'asc' },
      take: 200,
    });
    if (!pendingAlerts.length) return;

    const nowMs = Date.now();
    for (const alert of pendingAlerts) {
      const elapsedMin = (nowMs - alert.sent_at.getTime()) / 60_000;
      for (const policy of policies) {
        if (
          policy.alert_type &&
          policy.alert_type.toLowerCase() !== alert.alert_type.toLowerCase()
        ) {
          continue;
        }
        if (
          SEVERITY_RANK[alert.severity] < SEVERITY_RANK[policy.min_severity]
        ) {
          continue;
        }

        for (const step of policy.steps) {
          if (elapsedMin < step.delay_min) continue;
          if (step.channel !== 'email' && step.channel !== 'webhook') continue;

          const dedupKey = `escalation:sent:${alert.id}:${step.id}`;
          if (await this.wasStepDispatched(dedupKey)) continue;

          try {
            if (step.channel === 'email') {
              await this.emailService?.sendAlertNotification(step.target, {
                id: alert.id,
                alert_type: alert.alert_type,
                severity: alert.severity,
                message: alert.message,
              });
            } else {
              await this.webhooksService?.dispatchEscalation(step.target, {
                event: 'alert.escalated',
                alert_id: alert.id,
                alert_type: alert.alert_type,
                severity: alert.severity,
                camera_id: alert.camera_id,
                policy_id: policy.id,
                policy_name: policy.name,
                step_number: step.step_number,
                sent_at: alert.sent_at,
              });
            }
            await this.markStepDispatched(dedupKey);
          } catch (err) {
            this.logger.warn(
              `Escalation step ${step.id} (${step.channel}) failed for alert ${alert.id}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
      }
    }
  }
}
