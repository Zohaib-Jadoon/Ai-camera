import { isFireLabel, hasFireEvidence } from './fire-evidence';
import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger, OnModuleInit, Optional } from '@nestjs/common';
import { EventEmitter } from 'events';
import { CameraStatus, Role } from '@prisma/client';
import { AiEventsService } from '../ai-events/ai-events.service';
import { AlertsService } from '../alerts/alerts.service';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import type { Detection } from '@madad/types';
import { CameraService } from '../camera/camera.service';
import { FacesService } from '../faces/faces.service';
import { PrismaService } from '../prisma/prisma.service';
import { RecordingService } from '../recording/recording.service';
import { ModuleRef } from '@nestjs/core';
import { installSocketAuthentication } from './socket-auth';
import { EngineHealthService } from './engine-health.service';
import { PeopleOperationsService } from '../people-operations/people-operations.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import {
  EVERYDAY_OBJECTS,
  isWeaponLabel,
  hasWeaponEvidence,
} from './weapon-evidence';

const WEB_CLIENTS_ROOM = 'web-clients';
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Shared interface used by CameraService and ZoneService to broadcast updates. */
export interface IBroadcastGateway {
  broadcastCameraSync(): Promise<void>;
  broadcastZoneSync(cameraId: string): Promise<void>;
  isAiEngineConnected(): boolean;
  /** Internal bus: resolves pending stream-test promises by request_id. */
  readonly streamTestBus: EventEmitter;
  extractFaceEmbedding(imageB64: string): Promise<number[]>;
}

interface SocketUserData {
  sub?: string;
  email?: string;
  role?: string;
}

@WebSocketGateway({
  cors: {
    origin: process.env.CORS_ORIGIN
      ? process.env.CORS_ORIGIN.split(',').map((o) => o.trim())
      : '*',
    credentials: true,
  },
})
export class EventsGateway
  implements
    OnGatewayConnection,
    OnGatewayDisconnect,
    OnGatewayInit,
    OnModuleInit
{
  @WebSocketServer()
  server: Server;

  private logger: Logger = new Logger('EventsGateway');

  /** Tracks socket IDs that belong to the AI Engine (no JWT). */
  private aiEngineSockets = new Set<string>();
  private sessionTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** Internal EventEmitter used to resolve stream-test and RPC Promises. */
  readonly streamTestBus = new EventEmitter();

  private cameraService: CameraService;
  private facesService: FacesService;

  constructor(
    private aiEventsService: AiEventsService,
    private alertsService: AlertsService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private prisma: PrismaService,
    private recordingService: RecordingService,
    private moduleRef: ModuleRef,
    private engineHealth: EngineHealthService = new EngineHealthService(),
    private peopleOperations?: PeopleOperationsService,
    @Optional() private webhooksService?: WebhooksService,
  ) {}

  onModuleInit() {
    this.cameraService = this.moduleRef.get(CameraService, { strict: false });
    this.facesService = this.moduleRef.get(FacesService, { strict: false });
  }

  afterInit(server: Server): void {
    installSocketAuthentication(
      server,
      this.configService,
      this.jwtService,
      this.prisma,
    );
  }

  handleConnection(client: Socket): void {
    const clientData = client.data as {
      authenticatedEngine?: boolean;
      user?: SocketUserData;
      expiresAt?: number;
    };
    if (clientData.authenticatedEngine === true) {
      this.aiEngineSockets.add(client.id);
      this.engineHealth.connect(client.id);
      this.logger.log(`AI Engine connected: ${client.id}`);
      return;
    }
    const expiresAt = clientData.expiresAt;
    if (
      !clientData.user ||
      typeof expiresAt !== 'number' ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= Date.now()
    ) {
      client.disconnect(true);
      return;
    }
    // Isolate browser clients into their own room so AI Engine sockets never receive UI broadcasts.
    void client.join?.(WEB_CLIENTS_ROOM);

    // Recheck long lifetimes in bounded intervals to avoid Node timer overflow.
    const expire = () => {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) {
        this.sessionTimers.delete(client.id);
        client.emit('session_expired');
        client.disconnect(true);
        return;
      }
      const timer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
      timer.unref();
      this.sessionTimers.set(client.id, timer);
    };
    expire();
    this.logger.log(`Client connected: ${client.id}`);
  }

  handleDisconnect(client: Socket) {
    clearTimeout(this.sessionTimers.get(client.id));
    this.sessionTimers.delete(client.id);
    const wasAiEngine = this.aiEngineSockets.delete(client.id);
    this.engineHealth.disconnect(client.id);
    if (wasAiEngine && this.aiEngineSockets.size === 0) {
      void this.handleAiEngineOffline().catch(() => {});
    }
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  private async handleAiEngineOffline(): Promise<void> {
    if (!this.prisma?.camera?.findMany) return;
    const onlineCameras = await this.prisma.camera.findMany({
      where: { status: CameraStatus.ONLINE },
      select: { id: true, name: true },
    });
    if (!onlineCameras.length) return;

    await this.prisma.camera.updateMany({
      where: { id: { in: onlineCameras.map((c) => c.id) } },
      data: { status: CameraStatus.OFFLINE },
    });

    const timestamp = new Date().toISOString();
    for (const cam of onlineCameras) {
      this.emitToWebClients('camera_status', {
        camera_id: cam.id,
        status: CameraStatus.OFFLINE,
      });
      await this.webhooksService
        ?.dispatch('camera.offline', {
          camera_id: cam.id,
          camera_name: cam.name,
          status: CameraStatus.OFFLINE,
          reason: 'ai_engine_disconnected',
          timestamp,
        })
        .catch(() => {});
    }
  }

  private verifyAiEngine(client: Socket): boolean {
    if (!this.aiEngineSockets.has(client.id)) {
      this.logger.warn(
        `Rejected unauthorized AI Engine event from client ${client.id}`,
      );
      client.disconnect(true);
      return false;
    }
    return true;
  }

  private hasWebUserRole(client: Socket, allowedRoles: Role[]): boolean {
    const clientData = client.data as
      | { authenticatedEngine?: boolean; user?: SocketUserData }
      | undefined;
    if (clientData?.authenticatedEngine === true) return false;
    const role = clientData?.user?.role;
    return typeof role === 'string' && allowedRoles.includes(role as Role);
  }

  /** True when at least one AI Engine socket is connected. */
  isAiEngineConnected(): boolean {
    return this.aiEngineSockets.size > 0;
  }

  /** Socket IDs are private rooms; only authenticated engine IDs receive secrets. */
  emitToAiEngines(event: string, payload: unknown): void {
    for (const socketId of this.aiEngineSockets) {
      this.server.to(socketId).emit(event, payload);
    }
  }

  /** Emit strictly to authenticated web client room, never to AI Engine sockets. */
  private emitToWebClients(event: string, payload: unknown): void {
    if (typeof this.server?.to === 'function') {
      this.server.to(WEB_CLIENTS_ROOM).emit(event, payload);
      return;
    }
    this.server?.emit?.(event, payload);
  }

  @SubscribeMessage('detection')
  async handleDetection(client: Socket, payload: Detection): Promise<void> {
    if (!this.verifyAiEngine(client)) return;
    // Weapons and fire have exactly one alert path: authenticated, corroborated threat_alert events.
    if (
      isWeaponLabel(payload?.object_type) ||
      isFireLabel(payload?.object_type)
    ) {
      return;
    }
    this.logger.log(
      `Detection: ${payload.object_type} cam=${payload.camera_id}`,
    );

    try {
      const detection = await this.aiEventsService.createDetection({
        camera_id: payload.camera_id,
        object_type: payload.object_type,
        confidence: payload.confidence,
        timestamp: new Date(payload.timestamp),
        snapshot_url: payload.snapshot_url,
      });

      // Create an Alert row so the alerts dashboard shows it
      if (!EVERYDAY_OBJECTS.has(payload.object_type.toLowerCase())) {
        await this.alertsService
          .createFromDetection(detection)
          .catch((err: unknown) =>
            this.logger.error(
              `Failed to create alert for detection: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
      }

      this.emitToWebClients('detection', { ...payload, id: detection.id });
      if (!EVERYDAY_OBJECTS.has(payload.object_type.toLowerCase())) {
        this.emitToWebClients('alert', {
          ...payload,
          detection_id: detection.id,
        });
      }
    } catch (err: unknown) {
      this.logger.error(
        `Failed to persist detection: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  @SubscribeMessage('engine_health')
  handleEngineHealth(client: Socket, payload: unknown): void {
    if (!this.verifyAiEngine(client)) return;
    this.engineHealth.report(client.id, payload);
  }

  @SubscribeMessage('face_event')
  async handleFaceEvent(client: Socket, payload: any): Promise<void> {
    if (!this.verifyAiEngine(client)) return;
    const facePayload = (payload ?? {}) as {
      camera_id: string;
      person_id?: string;
      person_name?: string;
      is_known?: boolean;
      confidence: number;
      timestamp: string;
      alert_enabled?: boolean;
      confirmed?: boolean;
      alert_message?: string;
    };

    try {
      await this.peopleOperations?.observeFace(facePayload);
      const roomNotices =
        (await this.peopleOperations?.observeRoomFace(facePayload)) ?? [];
      for (const notice of roomNotices) {
        this.emitToWebClients('person_alert', notice);
      }
      if (roomNotices.length) await this.alertsService.invalidateActiveCount();
      await this.aiEventsService.createFaceEvent({
        camera_id: facePayload.camera_id,
        person_id: facePayload.person_id,
        confidence: facePayload.confidence,
        timestamp: new Date(facePayload.timestamp),
      });

      // Custom alert for known persons
      if (
        facePayload.is_known &&
        facePayload.person_name &&
        facePayload.alert_enabled === true &&
        facePayload.confirmed === true
      ) {
        const alertMessage =
          facePayload.alert_message ||
          `Person Identified: ${facePayload.person_name}`;
        try {
          await this.alertsService.create({
            event_id: `face-${facePayload.person_id || facePayload.person_name}-${Date.now()}`,
            alert_type: 'KNOWN_FACE_ARRIVAL',
            camera_id: facePayload.camera_id,
            object_type: 'KNOWN_FACE',
            rule_type: facePayload.person_name,
            person_id: facePayload.person_id,
            message: alertMessage,
          });
          // Emit specific notification for real-time UI toast
          this.emitToWebClients('person_alert', {
            person_id: facePayload.person_id,
            person_name: facePayload.person_name,
            message: alertMessage,
            camera_id: facePayload.camera_id,
            confidence: facePayload.confidence,
            timestamp: facePayload.timestamp,
          });
        } catch (err: unknown) {
          this.logger.error(
            `Failed to create person alert: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      this.emitToWebClients('alert', {
        ...facePayload,
        object_type: facePayload.is_known ? 'KNOWN_FACE' : 'UNKNOWN_FACE',
      });
    } catch (err: unknown) {
      this.logger.error(
        `Failed to persist face event: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  @SubscribeMessage('intrusion')
  async handleIntrusion(client: Socket, payload: any): Promise<void> {
    if (!this.verifyAiEngine(client)) return;
    const intrusionPayload = (payload ?? {}) as {
      camera_id: string;
      zone_id?: string;
      object_type?: string;
    };
    this.logger.log(
      `Intrusion: cam=${intrusionPayload.camera_id} zone=${intrusionPayload.zone_id}`,
    );

    // Persist to Alert table so it appears in the dashboard
    try {
      await this.alertsService.create({
        event_id: `intrusion-${intrusionPayload.camera_id}-${Date.now()}`,
        alert_type: 'INTRUSION',
        camera_id: intrusionPayload.camera_id,
        zone_id: intrusionPayload.zone_id,
        object_type: intrusionPayload.object_type,
      });
    } catch (err: unknown) {
      this.logger.error(
        `Failed to persist intrusion alert: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const eventId = `intrusion-${intrusionPayload.camera_id}-${intrusionPayload.zone_id || 'all'}-${Date.now()}`;
    const enrichedPayload = {
      ...intrusionPayload,
      id: eventId,
      alertId: eventId,
      object_type: 'INTRUSION',
      alert_type: 'INTRUSION',
      event_type: 'INTRUSION',
      breach_object: intrusionPayload.object_type || 'object',
    };

    // Emit both 'intrusion' (for live page banner & dedicated toast) and 'alert' (for global dashboard)
    this.emitToWebClients('intrusion', enrichedPayload);
    this.emitToWebClients('alert', enrichedPayload);
  }

  @SubscribeMessage('join-camera')
  handleJoinCamera(client: Socket, cameraId: unknown): void {
    if (
      !this.hasWebUserRole(client, [
        Role.ADMIN,
        Role.SECURITY_OPERATOR,
        Role.VIEWER,
      ]) ||
      typeof cameraId !== 'string' ||
      !UUID_REGEX.test(cameraId)
    ) {
      this.logger.warn(
        `Rejected invalid join-camera request from client ${client.id}`,
      );
      return;
    }
    void client.join(`camera:${cameraId}`);
    this.logger.log(`Client ${client.id} joined room camera:${cameraId}`);
  }

  @SubscribeMessage('leave-camera')
  handleLeaveCamera(client: Socket, cameraId: unknown): void {
    if (
      !this.hasWebUserRole(client, [
        Role.ADMIN,
        Role.SECURITY_OPERATOR,
        Role.VIEWER,
      ]) ||
      typeof cameraId !== 'string' ||
      !UUID_REGEX.test(cameraId)
    ) {
      return;
    }
    void client.leave(`camera:${cameraId}`);
    this.logger.log(`Client ${client.id} left room camera:${cameraId}`);
  }

  private async getCamerasForEngine() {
    const engineCameraService = this.cameraService as unknown as {
      findAllForEngine?: () => ReturnType<CameraService['findAll']>;
      findAll: CameraService['findAll'];
    };
    const cameras =
      typeof engineCameraService.findAllForEngine === 'function'
        ? await engineCameraService.findAllForEngine()
        : await engineCameraService.findAll();

    return Promise.all(
      cameras.map(async (cam) => {
        const masks = await this.prisma.privacyMask.findMany({
          where: { camera_id: cam.id },
          select: {
            x: true,
            y: true,
            width: true,
            height: true,
            label: true,
          },
        });
        return { ...cam, privacy_masks: masks };
      }),
    );
  }

  @SubscribeMessage('request_cameras')
  async handleRequestCameras(client: Socket) {
    // Camera configuration contains credentials and is only for authenticated engines.
    if (!this.verifyAiEngine(client)) return;
    try {
      const camerasWithMasks = await this.getCamerasForEngine();
      client.emit('sync_cameras', camerasWithMasks);
      this.logger.log(
        `Sent ${camerasWithMasks.length} cameras (with privacy masks) to client ${client.id}`,
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to fetch cameras: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  @SubscribeMessage('request_embeddings')
  async handleRequestEmbeddings(client: Socket) {
    if (!this.verifyAiEngine(client)) return;
    try {
      const embeddings = await this.facesService.getAllEmbeddings();
      client.emit('sync_embeddings', embeddings);
      this.logger.log(
        `Sent ${embeddings.length} face embeddings to AI Engine via socket`,
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to fetch embeddings for AI Engine: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Broadcast the full camera list to all connected AI Engine sockets.
   * Called after any camera create / update / delete mutation.
   */
  async broadcastCameraSync(): Promise<void> {
    try {
      const camerasWithMasks = await this.getCamerasForEngine();
      this.emitToAiEngines('sync_cameras', camerasWithMasks);
      this.logger.log(
        `Sent sync_cameras (${camerasWithMasks.length} cameras) to authenticated engines`,
      );
    } catch (err: unknown) {
      this.logger.error(
        `broadcastCameraSync failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Broadcast a zone update for a specific camera to AI engines and web clients.
   * Called after zone create / update / delete.
   */
  async broadcastZoneSync(cameraId: string): Promise<void> {
    try {
      const camera = (await this.cameraService.findOne(cameraId)) as {
        zones?: unknown[];
      } | null;
      if (!camera) return;
      const payload = {
        camera_id: cameraId,
        zones: camera.zones ?? [],
      };
      this.emitToAiEngines('sync_zones', payload);
      this.emitToWebClients('sync_zones', payload);
      this.logger.log(`Broadcast sync_zones for camera ${cameraId}`);
    } catch (err: unknown) {
      this.logger.error(
        `broadcastZoneSync failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Relay stream test results from the AI Engine back to HTTP callers.
   * Emits on the internal streamTestBus so CameraService's awaiting Promise resolves.
   */
  @SubscribeMessage('stream_test_result')
  handleStreamTestResult(client: Socket, payload: any): void {
    if (!this.verifyAiEngine(client)) return;
    const reqId = (payload as { request_id?: string } | undefined)?.request_id;
    this.logger.debug('Received stream test result from authenticated engine');
    if (reqId) {
      this.streamTestBus.emit(reqId, payload);
    }
  }

  /**
   * Relay face embedding extraction results from the AI Engine back to
   * the awaiting extractFaceEmbedding() Promise via streamTestBus.
   */
  @SubscribeMessage('extract_face_result')
  handleExtractFaceResult(client: Socket, payload: any): void {
    if (!this.verifyAiEngine(client)) return;
    const res = (payload ?? {}) as {
      request_id?: string;
      embedding?: number[];
      error?: string;
    };
    this.logger.log(
      `Face extraction result: request_id=${res.request_id} ` +
        `embedding_length=${res.embedding?.length ?? 0} error=${res.error ?? 'none'}`,
    );
    if (res.request_id) {
      this.streamTestBus.emit(res.request_id, res);
    }
  }

  async extractFaceEmbedding(imageB64: string): Promise<number[]> {
    if (!this.isAiEngineConnected()) {
      throw new Error('AI Engine is not connected');
    }

    const requestId = `extract-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;

    return new Promise((resolve, reject) => {
      const onResult = (result: { error?: string; embedding?: number[] }) => {
        clearTimeout(timer);
        if (result.error) {
          reject(new Error(result.error));
        } else if (!result.embedding) {
          reject(new Error('No embedding returned'));
        } else {
          resolve(result.embedding);
        }
      };

      const timer = setTimeout(() => {
        this.streamTestBus.removeListener(requestId, onResult);
        reject(new Error('Face extraction timed out'));
      }, 15000);

      this.streamTestBus.once(requestId, onResult);

      this.emitToAiEngines('extract_face', {
        request_id: requestId,
        image_b64: imageB64,
      });
    });
  }

  /**
   * AI Engine heartbeat — updates camera ONLINE/OFFLINE status in DB and
   * broadcasts changes to web clients and status transition webhooks.
   */
  @SubscribeMessage('camera_status')
  async handleCameraStatus(client: Socket, payload: any): Promise<void> {
    if (!this.verifyAiEngine(client)) return;
    const { camera_id, status } = (payload ?? {}) as {
      camera_id?: string;
      status?: CameraStatus;
    };
    if (
      typeof camera_id !== 'string' ||
      !camera_id ||
      !status ||
      !Object.values(CameraStatus).includes(status)
    ) {
      return;
    }

    try {
      const existing = await this.prisma.camera
        ?.findUnique?.({
          where: { id: camera_id },
          select: { id: true, name: true, status: true },
        })
        .catch(() => null);

      const result = await this.prisma.camera.updateMany({
        where: { id: camera_id },
        data: {
          status,
          ...(status === CameraStatus.ONLINE ? { last_seen: new Date() } : {}),
        },
      });

      if (result.count === 0) {
        this.logger.debug(
          `camera_status ignored: camera ${camera_id} not found in DB (stale AI Engine cache)`,
        );
        return;
      }

      this.emitToWebClients('camera_status', { camera_id, status });
      this.logger.log(`Camera ${camera_id} status → ${status}`);

      if (!existing || existing.status !== status) {
        const webhookEvent =
          status === CameraStatus.ONLINE
            ? 'camera.online'
            : status === CameraStatus.OFFLINE
              ? 'camera.offline'
              : null;
        if (webhookEvent) {
          void this.webhooksService
            ?.dispatch(webhookEvent, {
              camera_id,
              camera_name: existing?.name,
              status,
              timestamp: new Date().toISOString(),
            })
            .catch(() => {});
        }
      }
    } catch (err: unknown) {
      this.logger.error(
        `Failed to update camera status: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Relay live JPEG frames from the AI Engine to web clients watching the camera.
   */
  @SubscribeMessage('frame')
  handleFrame(client: Socket, payload: any): void {
    if (!this.verifyAiEngine(client)) return;
    const { camera_id, data } = (payload ?? {}) as {
      camera_id?: string;
      data?: string;
    };
    if (!camera_id || !data) return;
    this.server.to(`camera:${camera_id}`).emit('frame', { camera_id, data });
  }

  /**
   * 🐦 Frigate recording: AI Engine emits `start_recording` when detections fire.
   */
  @SubscribeMessage('start_recording')
  async handleStartRecording(client: Socket, payload: any): Promise<void> {
    if (!this.verifyAiEngine(client)) return;
    const { camera_id, trigger, duration_sec, record_url } = (payload ??
      {}) as {
      camera_id?: string;
      trigger?: string;
      duration_sec?: number;
      record_url?: string;
    };
    if (!camera_id || !trigger) return;
    try {
      await this.recordingService.startClip(
        camera_id,
        trigger,
        duration_sec ?? 30,
        record_url,
      );
      this.logger.log(
        `Recording started for camera ${camera_id} trigger=${trigger}`,
      );
    } catch {
      this.logger.error('Failed to start recording');
    }
  }

  // ── Training & Model Registry AI-Engine-only Events ──────────────────────

  @SubscribeMessage('model_swap_ack')
  handleModelSwapAck(client: Socket, payload: unknown): void {
    if (!this.verifyAiEngine(client)) return;
    this.streamTestBus.emit('model_swap_ack', payload);
    this.emitToWebClients('model_swap_ack', payload);
  }

  @SubscribeMessage('sync_registry')
  handleSyncRegistry(client: Socket, payload: unknown): void {
    if (!this.verifyAiEngine(client)) return;
    this.streamTestBus.emit('sync_registry', payload);
    this.emitToWebClients('sync_registry', payload);
  }

  @SubscribeMessage('sync_models')
  handleSyncModels(client: Socket, payload: unknown): void {
    if (!this.verifyAiEngine(client)) return;
    this.streamTestBus.emit('sync_models', payload);
  }

  @SubscribeMessage('training_progress')
  handleTrainingProgress(client: Socket, payload: unknown): void {
    if (!this.verifyAiEngine(client)) return;
    this.streamTestBus.emit('training_progress', payload);
    this.emitToWebClients('training_progress', payload);
  }

  // ── Advanced AI Event Handlers ──────────────────────────────────────────

  @SubscribeMessage('congestion')
  async handleCongestion(client: Socket, payload: any): Promise<void> {
    if (!this.verifyAiEngine(client)) return;
    const p = (payload ?? {}) as {
      camera_id: string;
      zone_id?: string;
      zone_name?: string;
      vehicle_count?: number;
      level?: string;
    };
    this.logger.warn(
      `Congestion ${p.level}: cam=${p.camera_id} zone=${p.zone_name} vehicles=${p.vehicle_count}`,
    );
    try {
      await this.alertsService.create({
        event_id: `congestion-${p.camera_id}-${Date.now()}`,
        alert_type: `CONGESTION_${p.level}`,
        camera_id: p.camera_id,
        zone_id: p.zone_id,
      });
    } catch (err: unknown) {
      this.logger.error(
        `Failed to persist congestion alert: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.emitToWebClients('alert', {
      ...p,
      object_type: `CONGESTION_${p.level}`,
    });
  }

  @SubscribeMessage('speed_violation')
  async handleSpeedViolation(client: Socket, payload: any): Promise<void> {
    if (!this.verifyAiEngine(client)) return;
    const p = (payload ?? {}) as {
      camera_id: string;
      track_id?: string;
      speed_kmh?: number;
    };
    this.logger.warn(
      `Speed violation: cam=${p.camera_id} track=${p.track_id} ${p.speed_kmh} km/h`,
    );
    try {
      await this.alertsService.create({
        event_id: `speed-${p.camera_id}-${p.track_id}-${Date.now()}`,
        alert_type: 'SPEED_VIOLATION',
        camera_id: p.camera_id,
      });
    } catch (err: unknown) {
      this.logger.error(
        `Failed to persist speed alert: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.emitToWebClients('alert', { ...p, object_type: 'SPEED_VIOLATION' });
  }

  @SubscribeMessage('wrong_way')
  async handleWrongWay(client: Socket, payload: any): Promise<void> {
    if (!this.verifyAiEngine(client)) return;
    const p = (payload ?? {}) as {
      camera_id: string;
      track_id?: string;
      line_name?: string;
    };
    this.logger.warn(
      `Wrong-way: cam=${p.camera_id} track=${p.track_id} line=${p.line_name}`,
    );
    try {
      await this.alertsService.create({
        event_id: `wrongway-${p.camera_id}-${p.track_id}-${Date.now()}`,
        alert_type: 'WRONG_WAY',
        camera_id: p.camera_id,
      });
    } catch (err: unknown) {
      this.logger.error(
        `Failed to persist wrong-way alert: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.emitToWebClients('alert', { ...p, object_type: 'WRONG_WAY' });
  }

  @SubscribeMessage('threat_alert')
  handleThreatAlert(client: Socket, payload: unknown): void {
    if (!this.verifyAiEngine(client)) return;
    const threatPayload = (payload ?? {}) as {
      camera_id?: string;
      object_type?: string;
      alert_type?: string;
      alert_title?: string;
      message?: string;
      severity?: string;
    };
    if (typeof threatPayload.object_type !== 'string') return;
    const rawType = threatPayload.object_type.toUpperCase();
    if (
      EVERYDAY_OBJECTS.has(rawType.toLowerCase()) &&
      (!threatPayload.alert_type ||
        String(threatPayload.alert_type).includes('WEAPON'))
    ) {
      return;
    }
    if (
      (isWeaponLabel(rawType) ||
        String(threatPayload.alert_type).includes('WEAPON')) &&
      !hasWeaponEvidence(threatPayload)
    ) {
      this.logger.debug(
        'Rejected weapon alert without current multi-frame/crop evidence',
      );
      return;
    }
    const isFire =
      isFireLabel(rawType) || isFireLabel(threatPayload.alert_type);
    if (isFire && !hasFireEvidence(threatPayload)) {
      this.logger.debug(
        'Rejected fire alert without model/crop/temporal evidence',
      );
      return;
    }
    const isWeapon = isWeaponLabel(rawType);
    const objType = isFire ? 'FIRE' : isWeapon ? 'WEAPON' : rawType;
    const alertType =
      threatPayload.alert_type ||
      (isFire
        ? 'FIRE_DETECTED'
        : isWeapon
          ? 'WEAPON_DETECTED'
          : 'THREAT_DETECTED');
    const message =
      threatPayload.message ||
      (isFire
        ? '🔥 Fire Detected'
        : isWeapon
          ? '⚠️ Weapon Detected'
          : '⚠️ Threat Detected');
    const alertTitle =
      threatPayload.alert_title ||
      (isFire
        ? '🔥 FIRE DETECTED'
        : isWeapon
          ? '⚠️ WEAPON DETECTED'
          : `⚠️ ${objType} DETECTED`);
    const camId = threatPayload.camera_id;
    this.logger.warn(
      `🚨 THREAT ALERT: ${objType} (${alertType}) cam=${camId} severity=${threatPayload.severity || 'CRITICAL'}`,
    );

    // Broadcast immediately to web clients so UI can flash red + sound siren
    this.emitToWebClients('threat_alert', {
      ...threatPayload,
      object_type: objType,
      alert_type: alertType,
      alert_title: alertTitle,
      message,
      severity: threatPayload.severity || 'CRITICAL',
    });

    // Persist alert to DB asynchronously (don't await — don't block the hot path)
    void this.alertsService
      .create({
        event_id: `threat-${camId}-${Date.now()}`,
        alert_type: alertType,
        camera_id: camId,
        object_type: objType,
        message,
      })
      .catch((err: unknown) =>
        this.logger.error(
          `Failed to persist threat alert: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  }

  @SubscribeMessage('safety_event')
  async handleSafetyEvent(client: Socket, payload: any): Promise<void> {
    if (!this.verifyAiEngine(client)) return;
    const p = (payload ?? {}) as { camera_id?: string; event_type?: string };
    const eventType = p.event_type || 'SAFETY_EVENT';
    this.logger.warn(`Safety event ${eventType}: cam=${p.camera_id}`);
    try {
      await this.alertsService.create({
        event_id: `safety-${p.camera_id}-${Date.now()}`,
        alert_type: eventType,
        camera_id: p.camera_id,
      });
    } catch (err: unknown) {
      this.logger.error(
        `Failed to persist safety alert: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.emitToWebClients('alert', { ...p, object_type: eventType });
  }

  @SubscribeMessage('plate_detected')
  async handlePlateDetected(client: Socket, payload: any): Promise<void> {
    if (!this.verifyAiEngine(client)) return;
    const p = (payload ?? {}) as {
      camera_id: string;
      plate_text: string;
      plate_confidence: number;
      timestamp: string;
    };
    this.logger.log(`Plate detected: cam=${p.camera_id} plate=${p.plate_text}`);
    try {
      await this.aiEventsService.createDetection({
        camera_id: p.camera_id,
        object_type: `LICENSE_PLATE:${p.plate_text}`,
        confidence: p.plate_confidence,
        timestamp: new Date(p.timestamp),
      });
    } catch (err: unknown) {
      this.logger.error(
        `Failed to persist plate detection: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.emitToWebClients('plate_detected', p);
  }

  @SubscribeMessage('reid_match')
  async handleReIDMatch(client: Socket, payload: any): Promise<void> {
    if (!this.verifyAiEngine(client)) return;
    try {
      await this.peopleOperations?.journey(
        payload as Parameters<PeopleOperationsService['journey']>[0],
      );
    } catch {
      this.logger.warn('Could not persist cross-camera candidate');
    }
    this.emitToWebClients('reid_match', payload);
  }

  @SubscribeMessage('person_count')
  async handlePersonCount(client: Socket, payload: any): Promise<void> {
    if (!this.verifyAiEngine(client)) return;
    try {
      await this.peopleOperations?.count(
        payload as Parameters<PeopleOperationsService['count']>[0],
      );
    } catch {
      this.logger.warn('Could not persist person count');
    }
  }

  @SubscribeMessage('clip_search_result')
  handleCLIPSearchResult(client: Socket, payload: any): void {
    if (!this.verifyAiEngine(client)) return;
    const res = (payload ?? {}) as { request_id?: string; results?: unknown[] };
    this.logger.log(`CLIP search result: ${res.results?.length ?? 0} matches`);
    if (res.request_id) {
      this.streamTestBus.emit(res.request_id, res);
    }
  }

  /**
   * Forward CLIP search requests from authorized operators/admins to AI Engine.
   */
  @SubscribeMessage('search_video')
  async handleSearchVideo(client: Socket, payload: any): Promise<void> {
    if (!this.hasWebUserRole(client, [Role.ADMIN, Role.SECURITY_OPERATOR])) {
      this.logger.warn(
        `Rejected unauthorized search_video from client ${client.id}`,
      );
      client.emit('search_video_result', {
        results: [],
        error: 'Forbidden',
      });
      return;
    }

    const rawQuery = (payload as { query?: unknown } | undefined)?.query;
    const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
    if (!query || query.length > 500) {
      client.emit('search_video_result', {
        results: [],
        error: 'No valid query provided',
      });
      return;
    }

    if (!this.isAiEngineConnected()) {
      client.emit('search_video_result', {
        results: [],
        error: 'AI Engine is not connected',
      });
      return;
    }

    const requestId = `clip-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
    this.emitToAiEngines('clip_search', { request_id: requestId, query });

    const result = await new Promise<unknown>((resolve) => {
      const timeout = setTimeout(() => {
        this.streamTestBus.removeAllListeners(requestId);
        resolve({ results: [], error: 'Search timed out' });
      }, 15000);

      this.streamTestBus.once(requestId, (data: unknown) => {
        clearTimeout(timeout);
        resolve(data);
      });
    });

    client.emit('search_video_result', result);
  }

  /**
   * Forward forecast requests from authorized operators/admins to AI Engine.
   */
  @SubscribeMessage('request_forecast')
  async handleRequestForecast(client: Socket, payload: any): Promise<void> {
    if (!this.hasWebUserRole(client, [Role.ADMIN, Role.SECURITY_OPERATOR])) {
      this.logger.warn(
        `Rejected unauthorized request_forecast from client ${client.id}`,
      );
      client.emit('forecast_result', {
        forecast: [],
        anomalies: [],
        error: 'Forbidden',
      });
      return;
    }

    const rawCameraId = (payload as { camera_id?: unknown } | undefined)
      ?.camera_id;
    let cameraId: string | undefined;
    if (
      rawCameraId !== undefined &&
      rawCameraId !== null &&
      rawCameraId !== ''
    ) {
      if (typeof rawCameraId !== 'string' || !UUID_REGEX.test(rawCameraId)) {
        client.emit('forecast_result', {
          forecast: [],
          anomalies: [],
          error: 'Invalid camera_id',
        });
        return;
      }
      cameraId = rawCameraId;
    }

    if (!this.isAiEngineConnected()) {
      client.emit('forecast_result', {
        forecast: [],
        anomalies: [],
        error: 'AI Engine is not connected',
      });
      return;
    }

    const requestId = `forecast-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
    this.emitToAiEngines('request_forecast', {
      request_id: requestId,
      camera_id: cameraId,
    });

    const result = await new Promise<unknown>((resolve) => {
      const timeout = setTimeout(() => {
        this.streamTestBus.removeAllListeners(requestId);
        resolve({ forecast: [], anomalies: [], error: 'Forecast timed out' });
      }, 15000);

      this.streamTestBus.once(requestId, (data: unknown) => {
        clearTimeout(timeout);
        resolve(data);
      });
    });

    client.emit('forecast_result', result);
  }

  @SubscribeMessage('forecast_result')
  handleForecastResult(client: Socket, payload: any): void {
    if (!this.verifyAiEngine(client)) return;
    const res = (payload ?? {}) as {
      request_id?: string;
      forecast?: unknown[];
    };
    this.logger.log(
      `Forecast result: ${res.forecast?.length ?? 0} predictions`,
    );
    if (res.request_id) {
      this.streamTestBus.emit(res.request_id, res);
    }
  }
}
