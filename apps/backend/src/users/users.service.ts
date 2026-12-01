import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma, Role, User } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';

export type SafeUser = Omit<User, 'password'>;

export const SAFE_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  role: true,
  isActive: true,
  avatar_url: true,
  oauth_provider: true,
  oauth_id: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type CreateUserPayload = Omit<Prisma.UserCreateInput, 'password'> & {
  password?: string;
};

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  private normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  private async assertAnotherActiveAdminExists(
    tx: Prisma.TransactionClient,
    targetUserId: string,
    message: string,
  ): Promise<void> {
    const otherActiveAdmins = await tx.user.count({
      where: {
        role: Role.ADMIN,
        isActive: true,
        id: { not: targetUserId },
      },
    });
    if (otherActiveAdmins === 0) {
      throw new ForbiddenException(message);
    }
  }

  async create(data: CreateUserPayload): Promise<SafeUser> {
    const rawPw =
      data.password && data.password.length > 0
        ? data.password
        : crypto.randomBytes(32).toString('hex');
    const hashedPassword = await bcrypt.hash(rawPw, 10);
    return this.prisma.user.create({
      data: {
        ...data,
        email: this.normalizeEmail(data.email),
        password: hashedPassword,
      },
      select: SAFE_USER_SELECT,
    });
  }

  async findAll(): Promise<SafeUser[]> {
    return this.prisma.user.findMany({
      select: SAFE_USER_SELECT,
    });
  }

  async findOne(email: string): Promise<SafeUser | null> {
    return this.prisma.user.findUnique({
      where: { email: this.normalizeEmail(email) },
      select: SAFE_USER_SELECT,
    });
  }

  /**
   * Internal authentication lookup that includes the bcrypt password hash.
   * Only returns active users; never expose this projection through API endpoints.
   */
  async findAuthUserByEmail(email: string): Promise<User | null> {
    return this.prisma.user.findUnique({
      where: {
        email: this.normalizeEmail(email),
        isActive: true,
      },
    });
  }

  async findById(id: string): Promise<SafeUser | null> {
    return this.prisma.user.findUnique({
      where: { id },
      select: SAFE_USER_SELECT,
    });
  }

  /**
   * Updates a user atomically while enforcing last-active-admin protection and
   * revoking refresh tokens whenever password, role, or active status is downgraded.
   */
  async update(
    id: string,
    data: Partial<Prisma.UserUpdateInput>,
  ): Promise<SafeUser> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.user.findUnique({
        where: { id },
        select: { id: true, role: true, isActive: true },
      });
      if (!existing) {
        throw new NotFoundException('User not found');
      }

      const deactivating = data.isActive === false;
      const demoting = data.role !== undefined && data.role !== Role.ADMIN;

      if (
        existing.role === Role.ADMIN &&
        existing.isActive &&
        (deactivating || demoting)
      ) {
        await this.assertAnotherActiveAdminExists(
          tx,
          id,
          'Cannot deactivate or demote the last remaining active administrator',
        );
      }

      const updateData: Prisma.UserUpdateInput = { ...data };
      if (typeof data.email === 'string') {
        updateData.email = this.normalizeEmail(data.email);
      }
      const passwordChanged =
        typeof data.password === 'string' && data.password.length > 0;
      if (passwordChanged) {
        updateData.password = await bcrypt.hash(data.password as string, 10);
      }

      const roleChanged =
        data.role !== undefined && data.role !== existing.role;
      if (deactivating || roleChanged || passwordChanged) {
        await tx.refreshToken.deleteMany({ where: { user_id: id } });
      }

      return tx.user.update({
        where: { id },
        data: updateData,
        select: SAFE_USER_SELECT,
      });
    });
  }

  async remove(id: string): Promise<SafeUser> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.user.findUnique({
        where: { id },
        select: { id: true, role: true, isActive: true },
      });
      if (!existing) {
        throw new NotFoundException('User not found');
      }

      if (existing.role === Role.ADMIN && existing.isActive) {
        await this.assertAnotherActiveAdminExists(
          tx,
          id,
          'Cannot delete the last remaining active administrator',
        );
      }

      await tx.refreshToken.deleteMany({ where: { user_id: id } });

      return tx.user.delete({
        where: { id },
        select: SAFE_USER_SELECT,
      });
    });
  }
}
