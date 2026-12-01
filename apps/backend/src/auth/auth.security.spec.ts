import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { Role } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { createHash } from 'crypto';
import { APP_VALIDATION_PIPE_OPTIONS } from '../common/pipes/validation-pipe.options';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from '../users/users.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { OAuthExchangeDto } from './dto/oauth-exchange.dto';
import { RegisterDto } from './dto/register.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { GoogleStrategy } from './google.strategy';
import { JwtStrategy } from './jwt.strategy';

interface MockAuthDb {
  refreshToken: {
    create: jest.Mock;
    findUnique: jest.Mock;
    deleteMany: jest.Mock;
  };
  passwordResetToken: {
    create: jest.Mock;
    deleteMany: jest.Mock;
    findFirst: jest.Mock;
  };
  user: {
    findUnique: jest.Mock;
    findFirst: jest.Mock;
    update: jest.Mock;
  };
  $transaction: jest.Mock;
}

describe('session security', () => {
  const user = {
    id: 'test-user',
    name: 'Operator',
    email: 'operator@example.invalid',
    role: Role.VIEWER,
    isActive: true,
  };
  let db: MockAuthDb;
  let usersService: { findOne: jest.Mock; findAuthUserByEmail: jest.Mock };
  let emailService: { sendPasswordReset: jest.Mock };
  let auth: AuthService;
  const jwt = new JwtService({
    secret: 'unit-test-only-secret-with-no-real-access',
    signOptions: { expiresIn: '15m' },
  });

  beforeEach(() => {
    db = {
      refreshToken: {
        create: jest.fn(),
        findUnique: jest.fn(),
        deleteMany: jest.fn(),
      },
      passwordResetToken: {
        create: jest.fn(),
        deleteMany: jest.fn(),
        findFirst: jest.fn(),
      },
      user: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
      },
      $transaction: jest.fn((arg: unknown) => {
        if (typeof arg === 'function') {
          return (arg as (tx: MockAuthDb) => unknown)(db);
        }
        return Promise.all(arg as Promise<unknown>[]);
      }),
    };
    usersService = {
      findOne: jest.fn(),
      findAuthUserByEmail: jest.fn(),
    };
    emailService = {
      sendPasswordReset: jest.fn().mockResolvedValue(undefined),
    };
    auth = new AuthService(
      usersService as unknown as UsersService,
      jwt,
      new ConfigService(),
      db as unknown as PrismaService,
      emailService as unknown as EmailService,
    );
  });

  it('issues opaque tokens and stores only their complete digest', async () => {
    const token = await auth.createRefreshToken(user.id);
    expect(token).toMatch(/^[a-f0-9]{80}$/);
    const createCalls = db.refreshToken.create.mock.calls as Array<
      [{ data: { token: string; user_id: string; expiresAt: Date } }]
    >;
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0][0].data.token).toBe(
      createHash('sha256').update(token).digest('hex'),
    );
    expect(createCalls[0][0].data.user_id).toBe(user.id);
    expect(createCalls[0][0].data.expiresAt).toBeInstanceOf(Date);
  });

  it('refreshes a valid token and returns a new pair using current user data', async () => {
    const token = 'a'.repeat(80);
    db.refreshToken.findUnique.mockResolvedValue({
      id: 'session',
      user,
      expiresAt: new Date(Date.now() + 60000),
    });
    db.refreshToken.deleteMany.mockResolvedValue({ count: 1 });
    const result = await auth.refreshTokens(token);
    const verified = jwt.verify<{ sub: string }>(result.access_token);
    expect(verified.sub).toBe(user.id);
    expect(result.refresh_token).not.toBe(token);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.refreshToken.create).toHaveBeenCalledTimes(1);
  });

  it('rejects a token already consumed by another request', async () => {
    db.refreshToken.findUnique.mockResolvedValue({
      id: 'session',
      user,
      expiresAt: new Date(Date.now() + 60000),
    });
    db.refreshToken.deleteMany.mockResolvedValue({ count: 0 });
    await expect(auth.refreshTokens('a'.repeat(80))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(db.refreshToken.create).not.toHaveBeenCalled();
  });

  it.each(['', 'jwt.with.dots', 'a'.repeat(79), 'g'.repeat(80)])(
    'rejects malformed refresh tokens before querying: %s',
    async (token) => {
      await expect(auth.refreshTokens(token)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(db.$transaction).not.toHaveBeenCalled();
    },
  );

  it.each(['missing', 'expired', 'inactive'])(
    'rejects %s refresh sessions',
    async (state) => {
      db.refreshToken.findUnique.mockResolvedValue(
        state === 'missing'
          ? null
          : {
              id: 'session',
              user: { ...user, isActive: state !== 'inactive' },
              expiresAt: new Date(
                Date.now() + (state === 'expired' ? -1000 : 60000),
              ),
            },
      );
      await expect(auth.refreshTokens('a'.repeat(80))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(db.refreshToken.create).not.toHaveBeenCalled();
    },
  );

  it('does not issue a session for inactive accounts, including OAuth login', async () => {
    await expect(
      auth.login({ ...user, isActive: false }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(db.refreshToken.create).not.toHaveBeenCalled();
  });

  it('loads current role rather than trusting stale JWT role claims', async () => {
    db.user.findUnique.mockResolvedValue(user);
    const strategy = new JwtStrategy(
      new ConfigService({ JWT_SECRET: 'unit-test-secret' }),
      db as unknown as PrismaService,
    );
    expect(await strategy.validate({ sub: user.id, role: 'ADMIN' })).toEqual({
      sub: user.id,
      role: 'VIEWER',
      email: user.email,
    });
  });

  it('rejects deactivated accounts even when the access token is unexpired', async () => {
    db.user.findUnique.mockResolvedValue({ ...user, isActive: false });
    const strategy = new JwtStrategy(
      new ConfigService({ JWT_SECRET: 'unit-test-secret' }),
      db as unknown as PrismaService,
    );
    await expect(strategy.validate({ sub: user.id })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejects passwords exceeding 72 bytes across login, register, and reset DTOs', async () => {
    const tooLong = 'p'.repeat(73);
    const loginErrors = await validate(
      plainToInstance(LoginDto, {
        email: 'a@example.com',
        password: tooLong,
      }),
    );
    const registerErrors = await validate(
      plainToInstance(RegisterDto, {
        name: 'User',
        email: 'a@example.com',
        password: tooLong,
      }),
    );
    const resetErrors = await validate(
      plainToInstance(ResetPasswordDto, {
        token: 'abc',
        password: tooLong,
      }),
    );
    expect(loginErrors.length).toBeGreaterThan(0);
    expect(registerErrors.length).toBeGreaterThan(0);
    expect(resetErrors.length).toBeGreaterThan(0);
  });

  it('returns uniform message on forgotPassword and wraps token replacement in a transaction', async () => {
    usersService.findOne.mockResolvedValueOnce(null);
    const missingRes = await auth.forgotPassword(' Unknown@Example.COM ');
    expect(missingRes).toEqual({
      message:
        'If an account exists for that email, a reset link has been sent.',
    });
    expect(emailService.sendPasswordReset).not.toHaveBeenCalled();

    usersService.findOne.mockResolvedValueOnce({ ...user, isActive: false });
    const inactiveRes = await auth.forgotPassword('operator@example.invalid');
    expect(inactiveRes).toEqual(missingRes);
    expect(emailService.sendPasswordReset).not.toHaveBeenCalled();

    usersService.findOne.mockResolvedValueOnce(user);
    const activeRes = await auth.forgotPassword(' Operator@Example.Invalid ');
    expect(activeRes).toEqual(missingRes);
    expect(db.passwordResetToken.deleteMany).toHaveBeenCalledWith({
      where: { email: 'operator@example.invalid' },
    });
    expect(db.passwordResetToken.create).toHaveBeenCalledTimes(1);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(emailService.sendPasswordReset).toHaveBeenCalledWith(
      'operator@example.invalid',
      expect.stringMatching(/^[a-f0-9]{64}$/),
    );
  });

  it('rejects unverified Google emails in GoogleStrategy', async () => {
    const loginWithGoogle = jest.fn();
    const strategy = new GoogleStrategy(
      new ConfigService({
        GOOGLE_CLIENT_ID: 'client-id',
        GOOGLE_CLIENT_SECRET: 'client-secret',
      }),
      { loginWithGoogle } as unknown as AuthService,
    );

    const doneUnverifiedJson = jest.fn();
    await strategy.validate(
      'at',
      'rt',
      {
        id: 'g-1',
        displayName: 'Test',
        emails: [{ value: 'user@example.com' }],
        _json: { email_verified: false },
      },
      doneUnverifiedJson,
    );
    expect(doneUnverifiedJson).toHaveBeenCalledWith(
      expect.any(UnauthorizedException),
      false,
    );
    expect(loginWithGoogle).not.toHaveBeenCalled();

    const doneUnverifiedList = jest.fn();
    await strategy.validate(
      'at',
      'rt',
      {
        id: 'g-2',
        displayName: 'Test',
        emails: [{ value: 'user@example.com', verified: false }],
      },
      doneUnverifiedList,
    );
    expect(doneUnverifiedList).toHaveBeenCalledWith(
      expect.any(UnauthorizedException),
      false,
    );
    expect(loginWithGoogle).not.toHaveBeenCalled();

    const doneVerified = jest.fn();
    loginWithGoogle.mockResolvedValue({
      access_token: 'jwt',
      refresh_token: 'rt',
      user,
    });
    await strategy.validate(
      'at',
      'rt',
      {
        id: 'g-3',
        displayName: 'Verified',
        emails: [{ value: 'user@example.com', verified: true }],
        _json: { email_verified: true },
      },
      doneVerified,
    );
    expect(doneVerified).toHaveBeenCalledWith(
      null,
      expect.objectContaining({ access_token: 'jwt' }),
    );
  });

  it('redirects Google OAuth callback with a single-use opaque code and exchanges it once', async () => {
    const controller = new AuthController(
      auth,
      new ConfigService({ WEB_URL: 'https://app.example.com' }),
    );
    const authPayload = {
      access_token: 'access-secret-jwt',
      refresh_token: 'refresh-secret-token',
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
    };
    const res: { redirect: jest.Mock<void, [string]> } = {
      redirect: jest.fn<void, [string]>(),
    };
    await controller.googleCallback(
      { user: authPayload },
      res as unknown as import('express').Response,
    );

    expect(res.redirect).toHaveBeenCalledTimes(1);
    const redirectUrl = res.redirect.mock.calls[0][0];
    expect(redirectUrl).toMatch(
      /^https:\/\/app\.example\.com\/auth\/callback\?code=[a-f0-9]{64}$/,
    );
    expect(redirectUrl).not.toContain('access-secret-jwt');
    expect(redirectUrl).not.toContain('refresh-secret-token');

    const code = new URL(redirectUrl).searchParams.get('code') ?? '';
    const pipe = new ValidationPipe(APP_VALIDATION_PIPE_OPTIONS);
    const dto = (await pipe.transform(
      { code },
      { type: 'body', metatype: OAuthExchangeDto },
    )) as OAuthExchangeDto;

    const exchanged = await controller.exchangeOAuthCode(dto);
    expect(exchanged).toEqual(authPayload);

    await expect(controller.exchangeOAuthCode(dto)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('revokes specific refresh token or all user sessions on logout', async () => {
    const controller = new AuthController(auth, new ConfigService());
    const rawRefresh = 'b'.repeat(80);

    await controller.logout(
      { user: { sub: user.id, email: user.email, role: user.role } },
      { refresh_token: rawRefresh },
    );
    expect(db.refreshToken.deleteMany).toHaveBeenCalledWith({
      where: {
        user_id: user.id,
        token: createHash('sha256').update(rawRefresh).digest('hex'),
      },
    });

    await controller.logout({
      user: { sub: user.id, email: user.email, role: user.role },
    });
    expect(db.refreshToken.deleteMany).toHaveBeenLastCalledWith({
      where: { user_id: user.id },
    });
  });
});
