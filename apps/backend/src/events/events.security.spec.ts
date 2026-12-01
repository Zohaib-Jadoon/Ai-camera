import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { EventsGateway } from './events.gateway';

interface MockSocket {
  id: string;
  handshake: { headers: Record<string, string>; auth: Record<string, unknown> };
  data: {
    authenticatedEngine: boolean;
    user?: { sub: string; role: string };
    expiresAt?: number;
  };
  user?: { sub: string; role: string };
  emit: jest.Mock;
  join: jest.Mock;
  leave: jest.Mock;
  disconnect: jest.Mock;
}

describe('AI service data boundaries', () => {
  let gateway: EventsGateway;
  let cameraService: { findAll: jest.Mock; findAllForEngine: jest.Mock };
  let facesService: { getAllEmbeddings: jest.Mock };
  let prismaMock: {
    privacyMask: { findMany: jest.Mock };
    camera: {
      findUnique: jest.Mock;
      updateMany: jest.Mock;
      findMany: jest.Mock;
    };
  };
  let webhooksMock: { dispatch: jest.Mock };
  let server: { emit: jest.Mock; to: jest.Mock };
  let targetedEmit: jest.Mock;
  const config = new ConfigService({
    AI_ENGINE_KEY: 'test-engine-key',
    JWT_SECRET: 'test-jwt-secret',
  });
  const socket = (id: string, key?: string): MockSocket => ({
    id,
    handshake: { headers: key ? { 'x-ai-engine-key': key } : {}, auth: {} },
    // Middleware authentication is covered separately with real socket connections.
    data: { authenticatedEngine: key === 'test-engine-key' },
    emit: jest.fn(),
    join: jest.fn(),
    leave: jest.fn(),
    disconnect: jest.fn(),
  });

  beforeEach(() => {
    cameraService = {
      findAll: jest
        .fn()
        .mockResolvedValue([
          { id: 'camera', rtsp_url: 'rtsp://redacted@example.invalid/live' },
        ]),
      findAllForEngine: jest
        .fn()
        .mockResolvedValue([
          { id: 'camera', rtsp_url: 'rtsp://fake:secret@example.invalid/live' },
        ]),
    };
    facesService = {
      getAllEmbeddings: jest
        .fn()
        .mockResolvedValue([{ embedding_vector: [0.1] }]),
    };
    prismaMock = {
      privacyMask: { findMany: jest.fn().mockResolvedValue([]) },
      camera: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'camera',
          name: 'Gate',
          status: 'OFFLINE',
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    webhooksMock = { dispatch: jest.fn().mockResolvedValue(undefined) };
    const moduleRef = {
      get: jest
        .fn()
        .mockReturnValueOnce(cameraService)
        .mockReturnValueOnce(facesService),
    };
    gateway = new EventsGateway(
      {} as never,
      {} as never,
      new JwtService(),
      config,
      prismaMock as never,
      {} as never,
      moduleRef as never,
      undefined,
      undefined,
      webhooksMock as never,
    );
    targetedEmit = jest.fn();
    server = {
      emit: jest.fn(),
      to: jest.fn().mockReturnValue({ emit: targetedEmit }),
    };
    gateway.server = server as never;
    gateway.onModuleInit();
  });

  it('rejects ordinary users requesting private camera configuration', async () => {
    const viewer = socket('viewer');
    viewer.user = { sub: 'user', role: 'VIEWER' };
    await gateway.handleRequestCameras(viewer as never);
    expect(viewer.disconnect).toHaveBeenCalledWith(true);
    expect(cameraService.findAllForEngine).not.toHaveBeenCalled();
    expect(viewer.emit).not.toHaveBeenCalled();
  });

  it('rejects ordinary users requesting face vectors', async () => {
    const viewer = socket('viewer');
    viewer.user = { sub: 'user', role: 'VIEWER' };
    await gateway.handleRequestEmbeddings(viewer as never);
    expect(facesService.getAllEmbeddings).not.toHaveBeenCalled();
    expect(viewer.disconnect).toHaveBeenCalledWith(true);
  });

  it('preserves configuration and embeddings for authenticated AI engines', async () => {
    const engine = socket('engine', 'test-engine-key');
    gateway.handleConnection(engine as never);
    await gateway.handleRequestCameras(engine as never);
    await gateway.handleRequestEmbeddings(engine as never);
    expect(cameraService.findAllForEngine).toHaveBeenCalledTimes(1);
    expect(engine.emit).toHaveBeenCalledWith('sync_cameras', expect.any(Array));
    expect(engine.emit).toHaveBeenCalledWith(
      'sync_embeddings',
      expect.any(Array),
    );
    expect(engine.join).not.toHaveBeenCalled();
  });

  it('never broadcasts camera secrets to browsers', async () => {
    gateway.handleConnection(socket('engine', 'test-engine-key') as never);
    await gateway.broadcastCameraSync();
    expect(server.emit).not.toHaveBeenCalled();
    expect(server.to).toHaveBeenCalledWith('engine');
    expect(targetedEmit).toHaveBeenCalledWith(
      'sync_cameras',
      expect.any(Array),
    );
  });

  it('does not broadcast when no AI engine is connected', () => {
    gateway.emitToAiEngines('extract_face', { image_b64: 'private' });
    expect(server.emit).not.toHaveBeenCalled();
    expect(server.to).not.toHaveBeenCalled();
  });

  it('removes disconnected engine identities from private delivery', () => {
    const engine = socket('engine', 'test-engine-key');
    gateway.handleConnection(engine as never);
    gateway.handleDisconnect(engine as never);
    gateway.emitToAiEngines('test_stream', { rtsp_url: 'private' });
    expect(server.to).not.toHaveBeenCalled();
  });

  it('disconnects user sockets at token expiry and clears the timer', () => {
    jest.useFakeTimers();
    try {
      const viewer = socket('viewer');
      viewer.data = {
        authenticatedEngine: false,
        user: { sub: 'user', role: 'VIEWER' },
        expiresAt: Date.now() + 1000,
      };
      gateway.handleConnection(viewer as never);
      expect(viewer.join).toHaveBeenCalledWith('web-clients');
      jest.advanceTimersByTime(1000);
      expect(viewer.emit).toHaveBeenCalledWith('session_expired');
      expect(viewer.disconnect).toHaveBeenCalledWith(true);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('cleans up expiry timers when a user disconnects early', () => {
    jest.useFakeTimers();
    try {
      const viewer = socket('viewer');
      viewer.data = {
        authenticatedEngine: false,
        user: { sub: 'user', role: 'VIEWER' },
        expiresAt: Date.now() + 60000,
      };
      gateway.handleConnection(viewer as never);
      gateway.handleDisconnect(viewer as never);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('restricts training/registry socket events strictly to AI Engine and relays to streamTestBus & web-clients', () => {
    const viewer = socket('viewer');
    viewer.data = {
      authenticatedEngine: false,
      user: { sub: 'u1', role: 'ADMIN' },
    };
    gateway.handleTrainingProgress(viewer as never, { sop_name: 'x' });
    expect(viewer.disconnect).toHaveBeenCalledWith(true);

    const engine = socket('engine', 'test-engine-key');
    gateway.handleConnection(engine as never);
    const seen: unknown[] = [];
    gateway.streamTestBus.once('training_progress', (p) => seen.push(p));
    gateway.streamTestBus.once('sync_registry', (p) => seen.push(p));
    gateway.streamTestBus.once('model_swap_ack', (p) => seen.push(p));

    gateway.handleTrainingProgress(engine as never, {
      sop_name: 'hardhat',
      epoch: 1,
    });
    gateway.handleSyncRegistry(engine as never, {
      hardhat: { sop_name: 'hardhat' },
    });
    gateway.handleModelSwapAck(engine as never, {
      sop_name: 'hardhat',
      status: 'ok',
    });

    expect(seen).toHaveLength(3);
    expect(server.to).toHaveBeenCalledWith('web-clients');
    expect(server.emit).not.toHaveBeenCalled();
  });

  it('enforces role checks on search_video/request_forecast and UUID validation on join-camera', async () => {
    const viewer = socket('viewer');
    viewer.data = {
      authenticatedEngine: false,
      user: { sub: 'v1', role: 'VIEWER' },
    };
    await gateway.handleSearchVideo(viewer as never, {
      query: 'person in red',
    });
    expect(viewer.emit).toHaveBeenCalledWith('search_video_result', {
      results: [],
      error: 'Forbidden',
    });

    await gateway.handleRequestForecast(viewer as never, {});
    expect(viewer.emit).toHaveBeenCalledWith('forecast_result', {
      forecast: [],
      anomalies: [],
      error: 'Forbidden',
    });

    gateway.handleJoinCamera(viewer as never, '../bad-id');
    expect(viewer.join).not.toHaveBeenCalled();

    const validCamUuid = '123e4567-e89b-12d3-a456-426614174000';
    gateway.handleJoinCamera(viewer as never, validCamUuid);
    expect(viewer.join).toHaveBeenCalledWith(`camera:${validCamUuid}`);
  });

  it('dispatches camera.online and camera.offline webhooks on status transition and engine disconnect', async () => {
    const engine = socket('engine', 'test-engine-key');
    gateway.handleConnection(engine as never);

    await gateway.handleCameraStatus(engine as never, {
      camera_id: 'camera',
      status: 'ONLINE',
    });
    expect(webhooksMock.dispatch).toHaveBeenCalledWith(
      'camera.online',
      expect.objectContaining({ camera_id: 'camera', status: 'ONLINE' }),
    );
    expect(server.to).toHaveBeenCalledWith('web-clients');

    prismaMock.camera.findMany.mockResolvedValue([
      { id: 'camera', name: 'Gate' },
    ]);
    gateway.handleDisconnect(engine as never);
    await new Promise((r) => setImmediate(r));
    expect(webhooksMock.dispatch).toHaveBeenCalledWith(
      'camera.offline',
      expect.objectContaining({
        camera_id: 'camera',
        status: 'OFFLINE',
        reason: 'ai_engine_disconnected',
      }),
    );
  });
});
