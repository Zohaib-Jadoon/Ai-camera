import {
  ExecutionContext,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { APP_VALIDATION_PIPE_OPTIONS } from '../common/pipes/validation-pipe.options';
import { EventsGateway } from '../events/events.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { FacesController } from './faces.controller';
import { FacesService } from './faces.service';

describe('face enrollment privacy over HTTP', () => {
  let app: INestApplication;
  let faces: Record<string, jest.Mock>;
  let gateway: {
    isAiEngineConnected: jest.Mock;
    extractFaceEmbedding: jest.Mock;
    emitToAiEngines: jest.Mock;
    server: { emit: jest.Mock };
  };
  let role: string;

  beforeEach(async () => {
    role = 'SECURITY_OPERATOR';
    faces = {
      findAllPersons: jest.fn().mockResolvedValue([]),
      getFaceEvents: jest.fn().mockResolvedValue([]),
      createPerson: jest.fn().mockResolvedValue({ id: 'person' }),
      createEnrolledPerson: jest.fn().mockResolvedValue({ id: 'person' }),
      saveEnrollment: jest
        .fn()
        .mockResolvedValue({ id: 'embedding', enrolled: true }),
      findOne: jest.fn().mockResolvedValue({ id: 'person', name: 'Test' }),
      addEmbedding: jest.fn().mockResolvedValue({ id: 'embedding' }),
      updatePerson: jest.fn().mockResolvedValue({ id: 'person' }),
      getUnknownFaces: jest.fn().mockResolvedValue([]),
      getAllEmbeddings: jest
        .fn()
        .mockResolvedValue([
          { person_id: 'person', embedding_vector: [0.1, 0.2] },
        ]),
    };
    gateway = {
      isAiEngineConnected: jest.fn().mockReturnValue(true),
      extractFaceEmbedding: jest.fn().mockResolvedValue([0.1, 0.2]),
      emitToAiEngines: jest.fn(),
      server: { emit: jest.fn() },
    };
    const module = await Test.createTestingModule({
      controllers: [FacesController],
      providers: [
        { provide: FacesService, useValue: faces },
        { provide: EventsGateway, useValue: gateway },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          context.switchToHttp().getRequest<{ user: unknown }>().user = {
            sub: 'operator',
            role,
          };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe(APP_VALIDATION_PIPE_OPTIONS));
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it.each(['VIEWER', 'SECURITY_OPERATOR'])(
    'denies bulk biometric export for %s',
    async (userRole) => {
      role = userRole;
      await request(app.getHttpServer() as Parameters<typeof request>[0])
        .get('/faces/embeddings')
        .expect(403);
      expect(faces.getAllEmbeddings).not.toHaveBeenCalled();
    },
  );

  it('permits an administrator to export embeddings', async () => {
    role = 'ADMIN';
    await request(app.getHttpServer() as Parameters<typeof request>[0])
      .get('/faces/embeddings')
      .expect(200);
    expect(faces.getAllEmbeddings).toHaveBeenCalledTimes(1);
  });

  it.each([
    '/faces/persons',
    '/faces/persons/person',
    '/faces/events',
    '/faces/unknown',
  ])(
    'denies VIEWER read access to biometric directory and events: %s',
    async (endpoint) => {
      role = 'VIEWER';
      await request(app.getHttpServer() as Parameters<typeof request>[0])
        .get(endpoint)
        .expect(403);
    },
  );

  it.each([
    '/faces/persons',
    '/faces/persons/person',
    '/faces/events',
    '/faces/unknown',
  ])('permits SECURITY_OPERATOR access to %s', async (endpoint) => {
    role = 'SECURITY_OPERATOR';
    await request(app.getHttpServer() as Parameters<typeof request>[0])
      .get(endpoint)
      .expect(200);
  });

  it.each(['/faces/persons', '/faces/persons/person/upload-image'])(
    'sends enrollment vectors only to engines: %s',
    async (endpoint) => {
      await request(app.getHttpServer() as Parameters<typeof request>[0])
        .post(endpoint)
        .send({
          ...(endpoint === '/faces/persons' ? { name: 'Test' } : {}),
          image_b64: 'dGVzdA==',
        })
        .expect(201);
      expect(gateway.emitToAiEngines).toHaveBeenCalledWith('sync_embeddings', [
        { person_id: 'person', embedding_vector: [0.1, 0.2] },
      ]);
      expect(gateway.server.emit).not.toHaveBeenCalled();
    },
  );

  it('does not create a person when photo extraction fails', async () => {
    gateway.extractFaceEmbedding.mockRejectedValue(
      new Error('No face detected'),
    );
    await request(app.getHttpServer() as Parameters<typeof request>[0])
      .post('/faces/persons')
      .send({ name: 'Test', image_b64: 'dGVzdA==' })
      .expect(400);
    expect(faces.createPerson).not.toHaveBeenCalled();
    expect(faces.createEnrolledPerson).not.toHaveBeenCalled();
  });

  it('returns a saved result with sync warning rather than reporting a failed save', async () => {
    faces.getAllEmbeddings.mockRejectedValue(
      new Error('temporary database read failure'),
    );
    const response = await request(
      app.getHttpServer() as Parameters<typeof request>[0],
    )
      .post('/faces/persons/person/upload-image')
      .send({ image_b64: 'dGVzdA==' })
      .expect(201);
    expect(response.body).toMatchObject({
      enrolled: true,
      engine_sync_pending: true,
    });
  });

  it.each(['garbage!', 'data:image/svg+xml;base64,PHN2Zz4='])(
    'rejects unsupported image payloads',
    async (image_b64) => {
      await request(app.getHttpServer() as Parameters<typeof request>[0])
        .post('/faces/persons/person/upload-image')
        .send({ image_b64 })
        .expect(400);
      expect(gateway.extractFaceEmbedding).not.toHaveBeenCalled();
    },
  );

  it('reports unavailable engine without writing enrollment', async () => {
    gateway.extractFaceEmbedding.mockRejectedValue(
      new Error('AI Engine is not connected'),
    );
    await request(app.getHttpServer() as Parameters<typeof request>[0])
      .post('/faces/persons/person/upload-image')
      .send({ image_b64: 'dGVzdA==' })
      .expect(503);
    expect(faces.saveEnrollment).not.toHaveBeenCalled();
  });

  it('paginates persons and omits giant inline base64 photo_url blobs in list/events queries', async () => {
    const prisma = {
      person: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'p1',
            name: 'Alice',
            tag: 'VIP',
            photo_url: `data:image/jpeg;base64,${'A'.repeat(50000)}`,
            faceEmbeddings: [{ id: 'e1' }],
            _count: { faceEvents: 1, faceEmbeddings: 1 },
          },
          {
            id: 'p2',
            name: 'Bob',
            tag: 'Employee',
            photo_url: '/api/storage/snapshot/cam/bob.jpg?sig=x&exp=999',
            faceEmbeddings: [{ id: 'e2' }],
            _count: { faceEvents: 0, faceEmbeddings: 1 },
          },
        ]),
      },
      faceEvent: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const svc = new FacesService(prisma as unknown as PrismaService);

    const list = await svc.findAllPersons(undefined, 999, -5);
    expect(prisma.person.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 200, skip: 0 }),
    );
    expect(list[0].photo_url).toBeNull();
    expect(list[0].has_photo).toBe(true);
    expect(list[1].photo_url).toBe(
      '/api/storage/snapshot/cam/bob.jpg?sig=x&exp=999',
    );

    await svc.getFaceEvents(undefined, -10);
    const faceEventCall = (
      prisma.faceEvent.findMany.mock.calls[0] as [
        { take: number; include: { person: unknown } },
      ]
    )[0];
    expect(faceEventCall.take).toBe(1);
    expect(faceEventCall.include.person).toEqual({
      select: { name: true, tag: true, alert_message: true },
    });
  });
});
