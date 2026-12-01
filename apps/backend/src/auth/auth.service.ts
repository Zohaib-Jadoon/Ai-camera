import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Role } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { Cache } from 'cache-manager';
import * as crypto from 'crypto';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { SafeUser, UsersService } from '../users/users.service';

export interface AuthUserSummary {
  id: string;
  name: string;
  email: string;
  role: Role;
}

export interface AuthLoginResponse {
  access_token: string;
  refresh_token: string;
  user: AuthUserSummary;
}

interface StoredOAuthCode {
  payload: AuthLoginResponse;
  expiresAt: number;
}

const OAUTH_CODE_TTL_MS = 60_000;
const MAX_OAUTH_FALLBACK_CODES = 1000;
const GENERIC_RESET_MESSAGE =
  'If an account exists for that email, a reset link has been sent.';

/** Opaque refresh tokens are stored as SHA-256 digests and rotated atomically. */
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly oauthCodeFallback = new Map<string, StoredOAuthCode>();
  private readonly inflightOAuthCodes = new Set<string>();

  constructor(
    private readonly usersService: UsersService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    @Optional() @Inject(CACHE_MANAGER) private readonly cache?: Cache,
  ) {}

  async validateUser(email: string, pass: string): Promise<SafeUser | null> {
    const user = await this.usersService.findAuthUserByEmail(email);
    if (user && user.isActive && (await bcrypt.compare(pass, user.password))) {
      return {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        isActive: user.isActive,
        avatar_url: user.avatar_url,
        oauth_provider: user.oauth_provider,
        oauth_id: user.oauth_id,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      };
    }
    return null;
  }

  async login(
    user: {
      id: string;
      name: string;
      email: string;
      role: Role;
      isActive: boolean;
    },
    database: Pick<PrismaService, 'refreshToken'> = this.prisma,
  ): Promise<AuthLoginResponse> {
    if (!user.isActive) {
      throw new UnauthorizedException('Account is inactive');
    }
    const payload = { email: user.email, sub: user.id, role: user.role };
    const access_token = this.jwtService.sign(payload);
    const refresh_token = await this.createRefreshToken(user.id, database);
    return {
      access_token,
      refresh_token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
    };
  }

  async register(data: { name?: string; email: string; password?: string }) {
    this.assertRegistrationAllowed();
    const user = await this.usersService.create({
      name: data.name ?? '',
      email: data.email.trim().toLowerCase(),
      password: data.password ?? '',
    });
    return this.login(user);
  }

  private assertRegistrationAllowed(): void {
    if (
      this.configService.get<string>('ALLOW_SELF_REGISTRATION', 'false') !==
      'true'
    ) {
      throw new ForbiddenException(
        'Self-registration is disabled. Contact your administrator for access.',
      );
    }
  }

  /**
   * Google OAuth login/register.
   * - Requires verified email when emailVerified flag is evaluated
   * - Finds by oauth_provider+oauth_id first (returning user)
   * - Falls back to normalized email match and links the Google account
   * - Creates a brand-new VIEWER account on first-time login if self-registration is enabled
   */
  async loginWithGoogle(profile: {
    googleId: string;
    name: string;
    email: string;
    avatar_url?: string;
    emailVerified?: boolean;
  }) {
    if (profile.emailVerified === false) {
      throw new UnauthorizedException('Google account email must be verified');
    }
    const normalizedEmail = profile.email?.trim().toLowerCase();
    if (!profile.googleId || !normalizedEmail) {
      throw new UnauthorizedException(
        'Google account did not provide required identity fields',
      );
    }

    // 1. Try to find by Google ID
    let user = await this.prisma.user.findFirst({
      where: { oauth_provider: 'google', oauth_id: profile.googleId },
    });

    if (user && !user.isActive) {
      throw new UnauthorizedException('Account is inactive');
    }

    // 2. Fall back to email match (link existing account)
    if (!user) {
      user = await this.prisma.user.findUnique({
        where: { email: normalizedEmail },
      });
      if (user) {
        if (!user.isActive) {
          throw new UnauthorizedException('Account is inactive');
        }
        if (
          user.oauth_provider === 'google' &&
          user.oauth_id &&
          user.oauth_id !== profile.googleId
        ) {
          throw new UnauthorizedException(
            'Account is already linked to a different Google profile',
          );
        }
        user = await this.prisma.user.update({
          where: { id: user.id },
          data: {
            oauth_provider: 'google',
            oauth_id: profile.googleId,
            avatar_url: profile.avatar_url ?? user.avatar_url,
          },
        });
      }
    }

    // 3. Create brand-new user
    if (!user) {
      this.assertRegistrationAllowed();
      const randomPassword = crypto.randomBytes(32).toString('hex');
      user = await this.prisma.user.create({
        data: {
          name: profile.name,
          email: normalizedEmail,
          password: await bcrypt.hash(randomPassword, 10),
          role: Role.VIEWER,
          oauth_provider: 'google',
          oauth_id: profile.googleId,
          avatar_url: profile.avatar_url,
        },
      });
    }

    return this.login(user);
  }

  private oauthCodeKey(code: string): string {
    return `oauth:code:${crypto.createHash('sha256').update(code).digest('hex')}`;
  }

  private pruneFallbackOAuthCodes(now: number): void {
    for (const [key, value] of this.oauthCodeFallback.entries()) {
      if (value.expiresAt <= now) {
        this.oauthCodeFallback.delete(key);
      }
    }
    while (this.oauthCodeFallback.size >= MAX_OAUTH_FALLBACK_CODES) {
      const oldest = this.oauthCodeFallback.keys().next();
      if (oldest.done) break;
      this.oauthCodeFallback.delete(oldest.value);
    }
  }

  /**
   * Generates a short-lived (60s) single-use opaque code so tokens are never
   * exposed in browser history, proxy logs, or Referer headers via query params.
   */
  async issueOAuthCode(authResult: AuthLoginResponse): Promise<string> {
    const code = crypto.randomBytes(32).toString('hex');
    const key = this.oauthCodeKey(code);
    const now = Date.now();
    const record: StoredOAuthCode = {
      payload: authResult,
      expiresAt: now + OAUTH_CODE_TTL_MS,
    };

    if (this.cache) {
      await this.cache.set(key, JSON.stringify(record), OAUTH_CODE_TTL_MS);
    } else {
      this.pruneFallbackOAuthCodes(now);
      this.oauthCodeFallback.set(key, record);
    }

    return code;
  }

  /** Atomically consumes a one-time OAuth code and returns the auth response. */
  async exchangeOAuthCode(code: string): Promise<AuthLoginResponse> {
    if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code)) {
      throw new UnauthorizedException('Invalid or expired OAuth code');
    }
    const key = this.oauthCodeKey(code);
    if (this.inflightOAuthCodes.has(key)) {
      throw new UnauthorizedException('Invalid or expired OAuth code');
    }
    this.inflightOAuthCodes.add(key);

    try {
      let record: StoredOAuthCode | undefined;
      if (this.cache) {
        const raw = await this.cache.get<string | StoredOAuthCode>(key);
        if (!raw) {
          throw new UnauthorizedException('Invalid or expired OAuth code');
        }
        await this.cache.del(key);
        record =
          typeof raw === 'string' ? (JSON.parse(raw) as StoredOAuthCode) : raw;
      } else {
        record = this.oauthCodeFallback.get(key);
        this.oauthCodeFallback.delete(key);
      }

      if (
        !record ||
        typeof record.expiresAt !== 'number' ||
        record.expiresAt <= Date.now() ||
        !record.payload?.access_token
      ) {
        throw new UnauthorizedException('Invalid or expired OAuth code');
      }

      return record.payload;
    } catch (err) {
      if (err instanceof UnauthorizedException) throw err;
      throw new UnauthorizedException('Invalid or expired OAuth code');
    } finally {
      this.inflightOAuthCodes.delete(key);
    }
  }

  /**
   * Store an indexed digest of the refresh token, not the raw token.
   * Returns the raw token to the client.
   */
  async createRefreshToken(
    userId: string,
    database: Pick<PrismaService, 'refreshToken'> = this.prisma,
  ): Promise<string> {
    const rawToken = crypto.randomBytes(40).toString('hex');
    // High-entropy opaque tokens can use an indexed digest lookup. Unlike bcrypt,
    // SHA-256 considers all 80 characters and does not truncate at 72 bytes.
    const tokenHash = crypto
      .createHash('sha256')
      .update(rawToken)
      .digest('hex');

    const expiresIn = this.configService.get<string>(
      'JWT_REFRESH_EXPIRY',
      '7d',
    );
    const expiresAt = new Date(Date.now() + this.parseExpiry(expiresIn));

    await database.refreshToken.create({
      data: { token: tokenHash, user_id: userId, expiresAt },
    });

    return rawToken; // only the raw token leaves the server
  }

  /** Legacy bcrypt refresh tokens require a fresh login after this deployment. */
  async refreshTokens(rawRefreshToken: string) {
    if (
      typeof rawRefreshToken !== 'string' ||
      !/^[a-f0-9]{80}$/.test(rawRefreshToken)
    ) {
      throw new UnauthorizedException('Invalid refresh token');
    }
    const tokenHash = crypto
      .createHash('sha256')
      .update(rawRefreshToken)
      .digest('hex');
    return this.prisma.$transaction(async (tx) => {
      const match = await tx.refreshToken.findUnique({
        where: { token: tokenHash },
        include: { user: true },
      });
      if (!match || match.expiresAt <= new Date() || !match.user.isActive) {
        throw new UnauthorizedException('Invalid or expired refresh token');
      }
      // A conditional delete lets only one concurrent request consume the token.
      // Replacement creation is in the same transaction, so failure restores it.
      const consumed = await tx.refreshToken.deleteMany({
        where: {
          id: match.id,
          token: tokenHash,
          expiresAt: { gt: new Date() },
        },
      });
      if (consumed.count !== 1) {
        throw new UnauthorizedException('Invalid or expired refresh token');
      }
      return this.login(match.user, tx);
    });
  }

  async logout(userId: string, refreshToken?: string) {
    if (refreshToken) {
      const tokenHash = crypto
        .createHash('sha256')
        .update(refreshToken)
        .digest('hex');
      await this.prisma.refreshToken.deleteMany({
        where: { user_id: userId, token: tokenHash },
      });
    } else {
      await this.prisma.refreshToken.deleteMany({
        where: { user_id: userId },
      });
    }
    return { message: 'Logged out successfully' };
  }

  async forgotPassword(email: string) {
    const normalizedEmail = email.trim().toLowerCase();
    const user = await this.usersService.findOne(normalizedEmail);
    if (!user || !user.isActive) {
      return { message: GENERIC_RESET_MESSAGE };
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto
      .createHash('sha256')
      .update(rawToken)
      .digest('hex');

    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await this.prisma.$transaction([
      this.prisma.passwordResetToken.deleteMany({
        where: { email: normalizedEmail },
      }),
      this.prisma.passwordResetToken.create({
        data: { email: normalizedEmail, token: tokenHash, expiresAt },
      }),
    ]);

    try {
      await this.emailService.sendPasswordReset(normalizedEmail, rawToken);
    } catch {
      // Never surface mail delivery failures as account-existence differences.
      this.logger.warn('Password reset email dispatch failed');
    }

    return { message: GENERIC_RESET_MESSAGE };
  }

  async resetPassword(token: string, newPassword: string) {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const resetToken = await this.prisma.passwordResetToken.findFirst({
      where: { token: tokenHash, expiresAt: { gt: new Date() } },
    });

    if (!resetToken) {
      throw new UnauthorizedException('Invalid or expired reset token');
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    const normalizedEmail = resetToken.email.trim().toLowerCase();

    const user = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException('Invalid or expired reset token');
    }

    // Atomic transaction: update password, revoke all sessions, clean up tokens
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: user.id },
        data: { password: hashedPassword },
      }),
      this.prisma.refreshToken.deleteMany({
        where: { user_id: user.id },
      }),
      this.prisma.passwordResetToken.deleteMany({
        where: { email: normalizedEmail },
      }),
    ]);

    return { message: 'Password has been reset successfully' };
  }

  private parseExpiry(expiry: string): number {
    const match = expiry.match(/^(\d+)([smhd])$/);
    if (!match) return 7 * 24 * 60 * 60 * 1000;
    const val = parseInt(match[1], 10);
    const unit = match[2];
    const multipliers: Record<string, number> = {
      s: 1000,
      m: 60 * 1000,
      h: 60 * 60 * 1000,
      d: 24 * 60 * 60 * 1000,
    };
    return val * (multipliers[unit] || multipliers['d']);
  }
}
