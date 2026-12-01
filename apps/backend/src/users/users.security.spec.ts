import {
  BadRequestException,
  ForbiddenException,
  ValidationPipe,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { APP_VALIDATION_PIPE_OPTIONS } from '../common/pipes/validation-pipe.options';
import { PrismaService } from '../prisma/prisma.service';
import { InviteUserDto } from './dto/invite-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UsersController } from './users.controller';
import { SAFE_USER_SELECT, UsersService } from './users.service';

interface MockUsersDb {
  user: {
    create: jest.Mock;
    findMany: jest.Mock;
    findUnique: jest.Mock;
    count: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
  };
  refreshToken: {
    deleteMany: jest.Mock;
  };
  $transaction: jest.Mock;
}

describe('Users RBAC, DTO mass-assignment, and secret stripping', () => {
  let db: MockUsersDb;
  let service: UsersService;
  let controller: UsersController;
  const pipe = new ValidationPipe(APP_VALIDATION_PIPE_OPTIONS);

  const safeAdmin = {
    id: 'admin-1',
    name: 'Admin One',
    email: 'admin@example.com',
    role: Role.ADMIN,
    isActive: true,
    avatar_url: null,
    oauth_provider: null,
    oauth_id: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    db = {
      user: {
        create: jest.fn(),
        findMany: jest.fn().mockResolvedValue([safeAdmin]),
        findUnique: jest.fn(),
        count: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      refreshToken: {
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn((fn: (tx: MockUsersDb) => unknown) => fn(db)),
    };
    service = new UsersService(db as unknown as PrismaService);
    controller = new UsersController(service);
  });

  it('rejects mass assignment and invalid passwords via ValidationPipe DTOs', async () => {
    await expect(
      pipe.transform(
        {
          name: 'User',
          email: 'user@example.com',
          role: 'VIEWER',
          isActive: false,
        },
        { type: 'body', metatype: InviteUserDto },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      pipe.transform(
        {
          name: 'User',
          email: 'user@example.com',
          role: 'VIEWER',
          password: 'a'.repeat(73),
        },
        { type: 'body', metatype: InviteUserDto },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      pipe.transform(
        { name: 'Updated', password: 'hacked', oauth_id: 'evil' },
        { type: 'body', metatype: UpdateUserDto },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('prevents non-ADMIN from elevating role or toggling isActive', () => {
    expect(() =>
      controller.update(
        'viewer-1',
        { user: { sub: 'viewer-1', email: 'v@e.com', role: Role.VIEWER } },
        { role: Role.ADMIN },
      ),
    ).toThrow(ForbiddenException);
  });

  it('prevents self-delete and deleting/deactivating/demoting the last remaining active ADMIN', async () => {
    expect(() =>
      controller.remove('admin-1', {
        user: { sub: 'admin-1', email: 'a@e.com', role: Role.ADMIN },
      }),
    ).toThrow(ForbiddenException);

    db.user.findUnique.mockResolvedValue({
      id: 'admin-1',
      role: Role.ADMIN,
      isActive: true,
    });
    db.user.count.mockResolvedValue(0);

    await expect(service.remove('admin-1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      service.update('admin-1', { isActive: false }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.update('admin-1', { role: Role.VIEWER }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('strips password hashes via SAFE_USER_SELECT and normalizes emails', async () => {
    db.user.create.mockResolvedValue(safeAdmin);
    const created = await service.create({
      name: 'Admin One',
      email: ' ADMIN@Example.COM ',
      password: 'StrongPassword123',
      role: Role.ADMIN,
    });
    expect(created).not.toHaveProperty('password');
    const createCalls = db.user.create.mock.calls as Array<
      [{ data: { email: string; password: string }; select: unknown }]
    >;
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0][0].data.email).toBe('admin@example.com');
    expect(typeof createCalls[0][0].data.password).toBe('string');
    expect(createCalls[0][0].data.password).not.toBe('StrongPassword123');
    expect(createCalls[0][0].select).toBe(SAFE_USER_SELECT);

    await service.findOne(' ADMIN@Example.COM ');
    expect(db.user.findUnique).toHaveBeenCalledWith({
      where: { email: 'admin@example.com' },
      select: SAFE_USER_SELECT,
    });

    await service.findAll();
    expect(db.user.findMany).toHaveBeenCalledWith({
      select: SAFE_USER_SELECT,
    });
  });

  it('revokes refresh tokens when a user is deactivated or role changes', async () => {
    db.user.findUnique.mockResolvedValue({
      id: 'user-2',
      role: Role.VIEWER,
      isActive: true,
    });
    db.user.update.mockResolvedValue({
      ...safeAdmin,
      id: 'user-2',
      role: Role.SECURITY_OPERATOR,
    });

    await service.update('user-2', { role: Role.SECURITY_OPERATOR });
    expect(db.refreshToken.deleteMany).toHaveBeenCalledWith({
      where: { user_id: 'user-2' },
    });

    db.refreshToken.deleteMany.mockClear();
    await service.update('user-2', { isActive: false });
    expect(db.refreshToken.deleteMany).toHaveBeenCalledWith({
      where: { user_id: 'user-2' },
    });
  });
});
