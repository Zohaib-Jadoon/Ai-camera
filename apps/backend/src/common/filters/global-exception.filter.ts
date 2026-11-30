import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

function sanitizeStack(stack?: string): string | undefined {
  if (!stack) return undefined;
  return stack.replace(
    /\b([a-z][a-z0-9+.-]*):\/\/([^/\s@]+)@([^\s]+)/gi,
    '$1://[redacted]@$3',
  );
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: any = 'Internal server error';
    let isPrismaError = false;

    if (
      exception &&
      typeof exception === 'object' &&
      'code' in exception &&
      (exception as any).clientVersion
    ) {
      isPrismaError = true;
      const prismaError = exception as any;
      if (prismaError.code === 'P2002') {
        status = HttpStatus.CONFLICT;
        message = 'A record with this value already exists';
      } else if (prismaError.code === 'P2025') {
        status = HttpStatus.NOT_FOUND;
        message = 'Record not found';
      } else if (prismaError.code === 'P2003') {
        status = HttpStatus.BAD_REQUEST;
        message = 'Foreign key constraint failed';
      } else {
        status = HttpStatus.INTERNAL_SERVER_ERROR;
        message = 'Database operation failed';
      }
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      message = exception.getResponse();
    }

    const errorResponse = {
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: request.path,
      message:
        typeof message === 'object'
          ? (message as any).message || message
          : message,
    };

    const routeLabel = `${request.method} ${request.route?.path ?? request.path} → ${status}`;
    if (status >= 500) {
      if (isPrismaError) {
        this.logger.error(
          `${routeLabel} [prisma=${(exception as any).code}]`,
        );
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
