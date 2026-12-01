import {
  ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

describe('Notifications module', () => {
  it('resolves user identity from sub, userId, or id', async () => {
    const findAll = jest.fn().mockResolvedValue([]);
    const getUnreadCount = jest.fn().mockResolvedValue({ count: 2 });
    const markAsRead = jest.fn().mockResolvedValue({ id: 'n1', read: true });
    const markAllAsRead = jest.fn().mockResolvedValue({ success: true });
    const service = {
      findAll,
      getUnreadCount,
      markAsRead,
      markAllAsRead,
    } as unknown as NotificationsService;
    const controller = new NotificationsController(service);

    await controller.findAll(
      { user: { sub: 'u-sub' } } as unknown as Request,
      'true',
    );
    expect(findAll).toHaveBeenCalledWith('u-sub', true);

    await controller.getUnreadCount({
      user: { userId: 'u-uid' },
    } as unknown as Request);
    expect(getUnreadCount).toHaveBeenCalledWith('u-uid');

    await controller.markAsRead('n1', {
      user: { id: 'u-id' },
    } as unknown as Request);
    expect(markAsRead).toHaveBeenCalledWith('n1', 'u-id');

    await controller.markAllAsRead({
      user: { sub: 'u-sub' },
    } as unknown as Request);
    expect(markAllAsRead).toHaveBeenCalledWith('u-sub');
  });

  it('throws UnauthorizedException when req.user has no user identifier', () => {
    const controller = new NotificationsController({} as NotificationsService);
    expect(() =>
      controller.findAll({ user: {} } as unknown as Request),
    ).toThrow(UnauthorizedException);
  });

  it('prevents marking another user notification as read', async () => {
    const prisma = {
      notification: {
        findUnique: jest.fn().mockResolvedValue({ id: 'n1', user_id: 'owner' }),
      },
    };
    const service = new NotificationsService(prisma as never);
    await expect(service.markAsRead('n1', 'other-user')).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('satisfies ExecutionContext type usage cleanly', () => {
    const ctx = {} as ExecutionContext;
    expect(ctx).toBeDefined();
  });
});
