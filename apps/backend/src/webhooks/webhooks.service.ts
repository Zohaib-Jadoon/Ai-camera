import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { WebhookConfig } from '@prisma/client';
import { createHmac } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { CreateWebhookDto } from './dto/create-webhook.dto';
import { UpdateWebhookDto } from './dto/update-webhook.dto';
import {
  assertResolvedHostSafe,
  validateWebhookUrl,
} from '../common/utils/camera-credentials';

export interface SanitizedWebhook {
  id: string;
  name: string;
  url: string;
  events: string[];
  has_secret: boolean;
  secret_masked: string | null;
  headers: unknown;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface WebhookDeliveryResult {
  success: boolean;
  status?: number;
  error?: string;
}

const RESERVED_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'x-webhook-signature',
  'x-webhook-event',
]);

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Strip raw HMAC secret from API responses so keys are never leaked after creation. */
  private sanitizeWebhook(webhook: WebhookConfig): SanitizedWebhook {
    const { secret, ...rest } = webhook;
    const hasSecret = Boolean(secret && secret.length > 0);
    return {
      ...rest,
      has_secret: hasSecret,
      secret_masked: hasSecret ? '••••••••' : null,
    };
  }

  private validateHeaders(
    headers?: Record<string, string>,
  ): Record<string, string> | undefined {
    if (headers === undefined) return undefined;
    const sanitized: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
      if (
        typeof key !== 'string' ||
        typeof value !== 'string' ||
        !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/.test(key) ||
        /[\r\n\0]/.test(value) ||
        value.length > 2048
      ) {
        throw new BadRequestException('Invalid webhook header');
      }
      if (!RESERVED_HEADERS.has(key.toLowerCase())) {
        sanitized[key] = value;
      }
    }
    return sanitized;
  }

  async create(dto: CreateWebhookDto): Promise<SanitizedWebhook> {
    validateWebhookUrl(dto.url);
    const headers = this.validateHeaders(dto.headers);
    const webhook = await this.prisma.webhookConfig.create({
      data: {
        ...dto,
        secret: dto.secret ? dto.secret : null,
        headers,
      },
    });
    return this.sanitizeWebhook(webhook);
  }

  async findAll(): Promise<SanitizedWebhook[]> {
    const webhooks = await this.prisma.webhookConfig.findMany({
      orderBy: { createdAt: 'desc' },
    });
    return webhooks.map((webhook) => this.sanitizeWebhook(webhook));
  }

  async findOne(id: string): Promise<SanitizedWebhook> {
    const webhook = await this.prisma.webhookConfig.findUnique({
      where: { id },
    });
    if (!webhook) throw new NotFoundException('Webhook not found');
    return this.sanitizeWebhook(webhook);
  }

  async update(id: string, dto: UpdateWebhookDto): Promise<SanitizedWebhook> {
    const existing = await this.prisma.webhookConfig.findUnique({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Webhook not found');

    if (dto.url !== undefined) {
      validateWebhookUrl(dto.url);
    }
    const headers =
      dto.headers !== undefined ? this.validateHeaders(dto.headers) : undefined;

    const webhook = await this.prisma.webhookConfig.update({
      where: { id },
      data: {
        ...dto,
        ...(dto.secret !== undefined
          ? { secret: dto.secret ? dto.secret : null }
          : {}),
        ...(headers !== undefined ? { headers } : {}),
      },
    });
    return this.sanitizeWebhook(webhook);
  }

  async remove(id: string): Promise<SanitizedWebhook> {
    const existing = await this.prisma.webhookConfig.findUnique({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Webhook not found');

    const deleted = await this.prisma.webhookConfig.delete({ where: { id } });
    return this.sanitizeWebhook(deleted);
  }

  /**
   * Single outbound delivery path enforcing URL validation, DNS-rebinding
   * host safety right before fetch(), and HMAC-SHA256 payload signing.
   */
  private async sendWebhook(
    webhook: WebhookConfig,
    event: string,
    payload: unknown,
  ): Promise<WebhookDeliveryResult> {
    const parsedUrl = validateWebhookUrl(webhook.url);
    await assertResolvedHostSafe(parsedUrl.hostname);

    const body = JSON.stringify(payload);
    const customHeaders =
      webhook.headers &&
      typeof webhook.headers === 'object' &&
      !Array.isArray(webhook.headers)
        ? (this.validateHeaders(webhook.headers as Record<string, string>) ??
          {})
        : {};

    const headers: Record<string, string> = {
      ...customHeaders,
      'Content-Type': 'application/json',
      'X-Webhook-Event': event,
    };

    if (webhook.secret) {
      const signature = createHmac('sha256', webhook.secret)
        .update(body)
        .digest('hex');
      headers['X-Webhook-Signature'] = `sha256=${signature}`;
    }

    const res = await fetch(parsedUrl.toString(), {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    });

    if (!res.ok) {
      this.logger.warn(
        `Webhook ${webhook.id} returned ${res.status} for event ${event}`,
      );
      return {
        success: false,
        status: res.status,
        error: `HTTP ${res.status}`,
      };
    }

    return { success: true, status: res.status };
  }

  async testWebhook(id: string): Promise<WebhookDeliveryResult> {
    const webhook = await this.prisma.webhookConfig.findUnique({
      where: { id },
    });
    if (!webhook) throw new NotFoundException('Webhook not found');

    const payload = {
      event: 'webhook.test',
      webhook_id: webhook.id,
      webhook_name: webhook.name,
      timestamp: new Date().toISOString(),
      message: 'Synthetic test payload from Madad Vision AI',
    };

    try {
      return await this.sendWebhook(webhook, 'webhook.test', payload);
    } catch (err) {
      return {
        success: false,
        error:
          err instanceof Error ? err.message : 'Webhook test delivery failed',
      };
    }
  }

  async dispatch(event: string, payload: unknown): Promise<void> {
    const webhooks = await this.prisma.webhookConfig.findMany({
      where: { enabled: true, events: { has: event } },
    });

    for (const webhook of webhooks) {
      try {
        await this.sendWebhook(webhook, event, payload);
      } catch {
        this.logger.error(`Webhook ${webhook.id} dispatch failed`);
      }
    }
  }

  /** Deliver an escalation step targeting a specific webhook name/ID or subscribed listeners. */
  async dispatchEscalation(target: string, payload: unknown): Promise<boolean> {
    const trimmedTarget = target.trim();
    const matchedByNameOrId = await this.prisma.webhookConfig.findMany({
      where: {
        enabled: true,
        OR: [{ id: trimmedTarget }, { name: trimmedTarget }],
      },
    });
    const webhooks =
      matchedByNameOrId.length > 0
        ? matchedByNameOrId
        : await this.prisma.webhookConfig.findMany({
            where: { enabled: true, events: { has: 'alert.escalated' } },
          });

    let delivered = false;
    for (const webhook of webhooks) {
      try {
        const res = await this.sendWebhook(webhook, 'alert.escalated', payload);
        if (res.success) delivered = true;
      } catch {
        this.logger.error(`Escalation webhook ${webhook.id} dispatch failed`);
      }
    }
    return delivered;
  }
}
