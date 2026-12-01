import {
  Controller,
  Get,
  Patch,
  Param,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { NotificationsService } from './notifications.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';

@ApiTags('notifications')
@ApiBearerAuth()
@Controller('notifications')
@UseGuards(JwtAuthGuard)
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  /** Resolve authenticated user ID from JwtStrategy (`sub`) with legacy fallbacks. */
  private getUserId(req: Request): string {
    const rawUser: unknown = req.user;
    if (rawUser && typeof rawUser === 'object') {
      const fields = new Map<string, unknown>(Object.entries(rawUser));
      for (const key of ['sub', 'userId', 'id']) {
        const value = fields.get(key);
        if (typeof value === 'string' && value.length > 0) {
          return value;
        }
      }
    }
    throw new UnauthorizedException('Authenticated user identity missing');
  }

  @Get()
  findAll(@Req() req: Request, @Query('unreadOnly') unreadOnly?: string) {
    return this.notificationsService.findAll(
      this.getUserId(req),
      unreadOnly === 'true',
    );
  }

  @Get('unread-count')
  getUnreadCount(@Req() req: Request) {
    return this.notificationsService.getUnreadCount(this.getUserId(req));
  }

  @Patch(':id/read')
  markAsRead(@Param('id') id: string, @Req() req: Request) {
    return this.notificationsService.markAsRead(id, this.getUserId(req));
  }

  @Patch('read-all')
  markAllAsRead(@Req() req: Request) {
    return this.notificationsService.markAllAsRead(this.getUserId(req));
  }
}
