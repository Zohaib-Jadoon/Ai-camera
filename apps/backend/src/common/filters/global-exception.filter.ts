import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

interface PrismaKnownErrorLike {
  code: string;
  clientVersion: unknown;
}

function isPrismaErrorLike(value: unknown): value is PrismaKnownErrorLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    typeof (value as { code?: unknown }).code === 'string' &&
    'clientVersion' in value &&
    Boolean((value as { clientVersion?: unknown }).clientVersion)
  );
}

function sanitizeStack(stack?: string): string | undefined {
  if (!stack) return undefined;
  return stack.replace(
    /\b([a-z][a-z0-9+.-]*):\/\/([^/\s@]+)@([^\s]+)/gi,
    '$1://[redacted]@$3',
  );
}

function extractHttpMessage(
  responseBody: string | object,
): string | string[] | object {
  if (
    typeof responseBody === 'object' &&
    responseBody !== null &&
    'message' in responseBody
  ) {
    const msg = (responseBody as { message?: unknown }).message;
    if (typeof msg === 'string' || Array.isArray(msg)) {
      return msg as string | string[];
    }
  }
  return responseBody;
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let status = Number(HttpStatus.INTERNAL_SERVER_ERROR);
    let message: string | string[] | object = 'Internal server error';
    let prismaCode: string | null = null;

    if (isPrismaErrorLike(exception)) {
      prismaCode = exception.code;
      if (exception.code === 'P2002') {
        status = Number(HttpStatus.CONFLICT);
        message = 'A record with this value already exists';
      } else if (exception.code === 'P2025') {
        status = Number(HttpStatus.NOT_FOUND);
        message = 'Record not found';
      } else if (exception.code === 'P2003') {
        status = Number(HttpStatus.BAD_REQUEST);
        message = 'Foreign key constraint failed';
      } else {
        status = Number(HttpStatus.INTERNAL_SERVER_ERROR);
        message = 'Database operation failed';
      }
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      message = extractHttpMessage(exception.getResponse());
    }

    const reqRoute = request.route as { path?: string } | undefined;
    const reqPath = reqRoute?.path ?? request.path;
    const errorResponse = {
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: request.path,
      message,
    };

    const routeLabel = `${request.method} ${reqPath} → ${status}`;
    if (status >= Number(HttpStatus.INTERNAL_SERVER_ERROR)) {
      if (prismaCode) {
        this.logger.error(`${routeLabel} [prisma=${prismaCode}]`);
      } else if (exception instanceof Error) {
        this.logger.error(routeLabel, sanitizeStack(exception.stack));
      } else {
        this.logger.error(routeLabel);
      }
    } else {
      this.logger.warn(routeLabel);
    }

    response.status(status).json(errorResponse);
  }
}
