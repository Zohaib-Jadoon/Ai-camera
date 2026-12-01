import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { timingSafeEqual } from 'crypto';
import { Server } from 'socket.io';
import { PrismaService } from '../prisma/prisma.service';

interface VerifiedJwtPayload {
  sub?: unknown;
  exp?: unknown;
}

interface SocketAuthData {
  user?: {
    sub: string;
    email: string;
    role: string;
  };
  expiresAt?: number;
  authenticatedEngine?: boolean;
}

/** Authenticate before Socket.IO admits clients to rooms or broadcasts. */
export function installSocketAuthentication(
  server: Server,
  config: ConfigService,
  jwt: JwtService,
  prisma: PrismaService,
): void {
  server.use((client, next) => {
    void (async () => {
      try {
        const authPayload = client.handshake.auth as
          | Record<string, unknown>
          | undefined;
        const token: unknown =
          authPayload?.token ?? client.handshake.headers.authorization;
        const clientData = client.data as SocketAuthData;
        if (token !== undefined) {
          if (typeof token !== 'string') throw new Error('Invalid token');
          const secret = config.getOrThrow<string>('JWT_SECRET');
          const payload = jwt.verify<VerifiedJwtPayload>(
            token.replace(/^Bearer /, ''),
            { secret },
          );
          if (
            typeof payload.sub !== 'string' ||
            !payload.sub ||
            typeof payload.exp !== 'number' ||
            !Number.isSafeInteger(payload.exp) ||
            payload.exp * 1000 <= Date.now()
          ) {
            throw new Error('Invalid session');
          }
          const user = await prisma.user.findUnique({
            where: { id: payload.sub },
            select: { id: true, email: true, role: true, isActive: true },
          });
          if (!user?.isActive || payload.exp * 1000 <= Date.now()) {
            throw new Error('Invalid session');
          }
          clientData.user = {
            sub: user.id,
            email: user.email,
            role: user.role,
          };
          clientData.expiresAt = payload.exp * 1000;
        } else {
          const key: unknown =
            client.handshake.headers['x-ai-engine-key'] ??
            authPayload?.['x-ai-engine-key'];
          const expected = config.getOrThrow<string>('AI_ENGINE_KEY');
          if (typeof key !== 'string' || !key || !expected)
            throw new Error('Invalid service key');
          const actualBytes = Buffer.from(key);
          const expectedBytes = Buffer.from(expected);
          if (
            actualBytes.length !== expectedBytes.length ||
            !timingSafeEqual(actualBytes, expectedBytes)
          ) {
            throw new Error('Invalid service key');
          }
          clientData.authenticatedEngine = true;
        }
        next();
      } catch {
        next(new Error('Unauthorized'));
      }
    })();
  });
}
