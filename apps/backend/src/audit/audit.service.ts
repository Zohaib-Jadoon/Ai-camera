import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

const SENSITIVE_AUDIT_KEY =
  /password|token|secret|rtsp_url|detect_url|record_url|embedding|image_b64|authorization|cookie|credential/i;

/** Recursively strips sensitive keys before persisting audit metadata. */
export function sanitizeAuditDetails(
  value: unknown,
  depth = 0,
): Prisma.InputJsonValue | undefined {
  if (value === null || value === undefined) return undefined;
  if (depth > 5) return '[truncated]';
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 50)
      .map((item) => sanitizeAuditDetails(item, depth + 1) ?? null);
  }
  if (typeof value === 'object') {
    const sanitized: Record<string, Prisma.InputJsonValue> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_AUDIT_KEY.test(key)) continue;
      const clean = sanitizeAuditDetails(entry, depth + 1);
      if (clean !== undefined) {
        sanitized[key] = clean;
      }
    }
    return sanitized;
  }
  return undefined;
}

export interface AuditLogEntry {
  user_id?: string;
  action: string;
  resource: string;
  resource_id?: string;
  details?: unknown;
  ip_address?: string;
}

@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async log(entry: AuditLogEntry): Promise<void> {
    try {
      const sanitizedDetails = sanitizeAuditDetails(entry.details);
      await this.prisma.auditLog.create({
        data: {
          user_id: entry.user_id,
          action: entry.action,
          resource: entry.resource,
          resource_id: entry.resource_id,
          details: sanitizedDetails,
          ip_address: entry.ip_address,
        },
      });
    } catch {
      // Silently fail audit logging to avoid breaking business logic
    }
  }
}
