import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Request } from 'express';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { AuditService, sanitizeAuditDetails } from './audit.service';

interface AuditableRequest extends Request {
  user?: {
    sub?: string;
    id?: string;
  };
}

const ACTION_MAP: Record<string, string> = {
  POST: 'created',
  PUT: 'updated',
  PATCH: 'updated',
  DELETE: 'deleted',
};

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : 'Request failed';
  return raw
    .replace(
      /\b([a-z][a-z0-9+.-]*):\/\/([^/\s@]+)@([^\s]+)/gi,
      '$1://[redacted]@$3',
    )
    .slice(0, 250);
}

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(private readonly auditService: AuditService) {}

  intercept(
    context: ExecutionContext,
    next: CallHandler<unknown>,
  ): Observable<unknown> {
    const request = context.switchToHttp().getRequest<AuditableRequest>();
    const method = request.method?.toUpperCase() ?? '';
    const mappedAction = ACTION_MAP[method];

    if (!mappedAction) {
      return next.handle();
    }

    const userId = request.user?.sub || request.user?.id;
    const ip = request.ip;
    const controllerName = context.getClass().name;
    const resource = controllerName.replace('Controller', '');
    const baseAction = `${resource.toLowerCase()}.${mappedAction}`;
    const paramId =
      typeof request.params?.id === 'string' ? request.params.id : undefined;
    const sanitizedBody = sanitizeAuditDetails(request.body);

    const baseDetails: Record<string, unknown> = {
      path: request.path,
      method,
      ...(sanitizedBody &&
      typeof sanitizedBody === 'object' &&
      !Array.isArray(sanitizedBody) &&
      Object.keys(sanitizedBody).length > 0
        ? { body: sanitizedBody }
        : {}),
    };

    return next.handle().pipe(
      tap({
        next: (result: unknown) => {
          const resultId =
            result &&
            typeof result === 'object' &&
            'id' in result &&
            typeof (result as { id?: unknown }).id === 'string'
              ? (result as { id: string }).id
              : paramId;
          this.auditService
            .log({
              user_id: userId,
              action: baseAction,
              resource,
              resource_id: resultId,
              ip_address: ip,
              details: { ...baseDetails, outcome: 'success' },
            })
            .catch(() => {});
        },
        error: (err: unknown) => {
          const statusCode =
            err instanceof HttpException ? err.getStatus() : 500;
          this.auditService
            .log({
              user_id: userId,
              action: `${baseAction}.failed`,
              resource,
              resource_id: paramId,
              ip_address: ip,
              details: {
                ...baseDetails,
                outcome: 'failed',
                statusCode,
                error: sanitizeErrorMessage(err),
              },
            })
            .catch(() => {});
        },
      }),
    );
  }
}
