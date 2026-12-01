import {
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Request } from 'express';
import { StorageService } from './storage.service';

/**
 * Authorizes snapshot reads via either a valid HMAC query signature (`?sig=&exp=`)
 * for browser `<img>` elements or a standard Passport JWT Bearer token.
 */
@Injectable()
export class SnapshotAuthGuard extends AuthGuard('jwt') {
  constructor(private readonly storageService: StorageService) {
    super();
  }

  canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<Request>();
    const params = req.params as { cameraId?: string; filename?: string };
    const sig = typeof req.query?.sig === 'string' ? req.query.sig : undefined;
    const exp = typeof req.query?.exp === 'string' ? req.query.exp : undefined;

    if (sig !== undefined || exp !== undefined) {
      if (
        !params.cameraId ||
        !params.filename ||
        !this.storageService.verifySnapshotSignature(
          params.cameraId,
          params.filename,
          sig,
          exp,
        )
      ) {
        throw new ForbiddenException('Invalid or expired snapshot signature');
      }
      return true;
    }

    return super.canActivate(context);
  }
}
