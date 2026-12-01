import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ValidationPipe, Logger } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import * as helmet from 'helmet';
import compression from 'compression';
import { ConfigService } from '@nestjs/config';
import * as express from 'express';
import { APP_VALIDATION_PIPE_OPTIONS } from './common/pipes/validation-pipe.options';

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  // bodyParser: false — we register our own parser with a 20 MB limit.
  // NestJS/Express default is 100 KB which breaks face photo base64 uploads.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn', 'log', 'debug'],
    bodyParser: false,
  });
  app.enableShutdownHooks();

  // Honour X-Forwarded-For / X-Forwarded-Proto from reverse proxy (nginx)
  app.set('trust proxy', 1);

  // ── Body parser — MUST be first middleware ────────────────────────────────
  // 20 MB gives plenty of headroom for compressed face photos (~50–200 KB).
  app.use(express.json({ limit: '20mb' }));
  app.use(express.urlencoded({ limit: '20mb', extended: true }));

  const configService = app.get(ConfigService);
  const isProduction = configService.get('NODE_ENV') === 'production';

  // ── Security headers ──────────────────────────────────────────────────────
  app.use(
    helmet.default({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'blob:'],
          connectSrc: ["'self'", 'ws:', 'wss:'],
          fontSrc: ["'self'"],
          frameSrc: ["'none'"],
          objectSrc: ["'none'"],
          ...(isProduction
            ? { upgradeInsecureRequests: [] }
            : { upgradeInsecureRequests: null }),
        },
      },
      hsts: isProduction
        ? { maxAge: 31_536_000, includeSubDomains: true, preload: true }
        : false,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      noSniff: true,
      frameguard: { action: 'deny' },
      hidePoweredBy: true,
    }),
  );

  // ── Compression ───────────────────────────────────────────────────────────
  app.use(compression());

  // ── CORS ──────────────────────────────────────────────────────────────────
  const corsOrigin = configService.get<string>('CORS_ORIGIN', '*');
  const trimmedCors = corsOrigin.trim();
  if (isProduction && (trimmedCors === '*' || !trimmedCors)) {
    throw new Error(
      'CORS_ORIGIN must explicitly list allowed origins in production',
    );
  }
  const allowedOrigins =
    trimmedCors === '*'
      ? null
      : trimmedCors
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean);

  app.enableCors({
    origin: allowedOrigins
      ? allowedOrigins
      : (
          requestOrigin: string | undefined,
          callback: (err: Error | null, allow?: boolean) => void,
        ) => {
          callback(null, true);
        },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  });

  // ── Validation pipe ───────────────────────────────────────────────────────
  app.useGlobalPipes(new ValidationPipe(APP_VALIDATION_PIPE_OPTIONS));

  // GlobalExceptionFilter is registered via APP_FILTER in AppModule (DI-aware).
  // DO NOT add app.useGlobalFilters() here — it would create a second, non-DI instance.

  // ── API prefix ────────────────────────────────────────────────────────────
  app.setGlobalPrefix('api');

  // ── Swagger (dev only) ────────────────────────────────────────────────────
  if (!isProduction) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Madad Vision AI API')
      .setDescription('REST API for Madad Vision AI surveillance platform')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('api/docs', app, document);
    logger.log(`Swagger docs at: http://localhost:3001/api/docs`);
  }

  const port = configService.get<number>('PORT', 3001);
  await app.listen(port);
  logger.log(`Madad Vision AI Backend running on port ${port}`);
}

void bootstrap();
