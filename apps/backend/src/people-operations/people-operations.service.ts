import {
  BadRequestException,
  ConflictException,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
  Logger,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { attendanceDays } from './attendance-time';

interface FaceObservationPayload {
  timestamp?: unknown;
  person_id?: unknown;
  person_name?: unknown;
  camera_id?: unknown;
  is_known?: unknown;
  confirmed?: unknown;
  quality_ok?: unknown;
  confidence?: unknown;
}

interface CountObservationPayload {
  timestamp?: unknown;
  count?: unknown;
  camera_id?: unknown;
}

interface JourneyObservationPayload {
  timestamp?: unknown;
  camera_id?: unknown;
  matched_camera?: unknown;
  track_id?: unknown;
  global_id?: unknown;
  model?: unknown;
  similarity?: unknown;
}

@Injectable()
export class PeopleOperationsService implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private readonly logger = new Logger(PeopleOperationsService.name);
  private readonly personQueues = new Map<string, Promise<void>>();

  constructor(private readonly prisma: PrismaService) {}

  /** Per-person async mutex preventing concurrent observations from racing out of order. */
  private async enqueuePersonTask<T>(
    queueKey: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const prev = this.personQueues.get(queueKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => current,
      () => current,
    );
    this.personQueues.set(queueKey, tail);
    await prev.catch(() => {});
    try {
      return await task();
    } finally {
      release();
      if (this.personQueues.get(queueKey) === tail) {
        this.personQueues.delete(queueKey);
      }
    }
  }

  onModuleInit() {
    this.timer = setInterval(
      () =>
        void this.purge().catch(() =>
          this.logger.warn('People telemetry retention failed'),
        ),
      3_600_000,
    );
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async purge() {
    await this.prisma.personRoomMovement.deleteMany({
      where: { timestamp: { lt: new Date(Date.now() - 30 * 86400000) } },
    });
    await this.prisma.personRoomState.deleteMany({
      where: { last_seen: { lt: new Date(Date.now() - 86400000) } },
    });
    await this.prisma.personCountSample.deleteMany({
      where: { timestamp: { lt: new Date(Date.now() - 30 * 86400000) } },
    });
    await this.prisma.personJourney.deleteMany({
      where: { timestamp: { lt: new Date(Date.now() - 7 * 86400000) } },
    });
    await this.prisma.attendanceReceipt.deleteMany({
      where: { timestamp: { lt: new Date(Date.now() - 90 * 86400000) } },
    });
  }

  private sourceTime(value: unknown): Date | null {
    if (typeof value !== 'string') return null;
    const t = new Date(value);
    // Reject replayed/invalid future telemetry. Engines must send UTC capture time.
    return Number.isFinite(t.getTime()) &&
      t.getTime() <= Date.now() + 60_000 &&
      t.getTime() >= Date.now() - 86400000
      ? t
      : null;
  }

  /** Named room observations only; camera silence and appearance ReID never imply a departure. */
  async observeRoomFace(payload: FaceObservationPayload) {
    const timestamp = this.sourceTime(payload?.timestamp);
    if (
      !timestamp ||
      Math.abs(Date.now() - timestamp.getTime()) > 60000 ||
      typeof payload?.person_id !== 'string' ||
      typeof payload?.camera_id !== 'string' ||
      payload.is_known !== true ||
      payload.confirmed !== true ||
      payload.quality_ok !== true ||
      typeof payload.confidence !== 'number' ||
      !Number.isFinite(payload.confidence) ||
      payload.confidence > 1
    )
      return [];

    const personId = payload.person_id;
    const cameraId = payload.camera_id;
    const confidence = payload.confidence;

    return this.enqueuePersonTask(`room:${personId}`, () =>
      this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`room:${personId}`}))`;
        // Read opt-in after acquiring the same lock used when preferences are changed.
        const person = await tx.person.findUnique({
          where: { id: personId },
        });
        if (
          !person ||
          (!person.room_entry_alerts && !person.room_exit_alerts) ||
          !person.room_camera_ids.includes(cameraId)
        )
          return [];
        const camera = await tx.camera.findUnique({
          where: { id: cameraId },
          include: { group: true },
        });
        if (
          !camera?.face_enabled ||
          !camera.group ||
          !['INSIDE', 'ENTRY', 'EXIT'].includes(camera.movement_role) ||
          confidence < camera.face_match_threshold
        )
          return [];
        let previous = await tx.personRoomState.findUnique({
          where: { person_id: person.id },
        });
        if (previous && timestamp <= previous.last_seen) return [];
        if (previous) {
          const source = await tx.camera.findUnique({
            where: { id: previous.camera_id },
          });
          if (
            !source?.face_enabled ||
            source.movement_role === 'OFF' ||
            source.group_id !== previous.room_id ||
            !person.room_camera_ids.includes(previous.camera_id)
          )
            previous = null;
        }
        const inside = camera.movement_role !== 'EXIT';
        const sameRoom = previous?.room_id === camera.group.id;
        if (previous && sameRoom && previous.inside === inside) {
          await tx.personRoomState.update({
            where: { person_id: person.id },
            data: {
              last_seen: timestamp,
              camera_id: camera.id,
              room_name: camera.group.name,
            },
          });
          return [];
        }
        // Ignore conflicting overlapping views and debounce repeated room changes.
        if (
          previous &&
          (timestamp.getTime() - previous.last_seen.getTime() < 2000 ||
            timestamp.getTime() - previous.changed_at.getTime() <
              person.room_cooldown_sec * 1000)
        )
          return [];
        if (
          !inside &&
          previous &&
          !sameRoom &&
          timestamp.getTime() - previous.last_seen.getTime() < 600000
        )
          return [];
        const transitions: {
          room_id: string;
          room_name: string;
          action: string;
          evidence: string;
          message: string;
        }[] = [];
        if (
          inside &&
          previous?.inside &&
          !sameRoom &&
          timestamp.getTime() - previous.last_seen.getTime() <= 600000
        ) {
          transitions.push({
            room_id: previous.room_id,
            room_name: previous.room_name,
            action: 'LEFT',
            evidence: 'ROOM_HANDOFF_INFERRED',
            message: `${person.name} left ${previous.room_name} (inferred: now seen in ${camera.group.name}; review required)`,
          });
        }
        transitions.push({
          room_id: camera.group.id,
          room_name: camera.group.name,
          action: inside ? 'ENTERED' : 'LEFT',
          evidence:
            camera.movement_role === 'INSIDE'
              ? 'ROOM_SIGHTING_INFERRED'
              : 'CONFIGURED_BOUNDARY_CAMERA',
          message: inside
            ? `${person.name} entered ${camera.group.name} (inferred from a confirmed face sighting; review required)`
            : `${person.name} left ${camera.group.name} (exit-camera observation, direction not verified; review required)`,
        });
        const notices: {
          person_id: string;
          person_name: string;
          camera_id: string;
          alert_id: string;
          alert_type: string;
          message: string;
          confidence: number;
          timestamp: string;
        }[] = [];
        for (const transition of transitions) {
          const row = await tx.personRoomMovement.create({
            data: {
              ...transition,
              person_id: person.id,
              camera_id: camera.id,
              camera_name: camera.name,
              confidence,
              timestamp,
            },
          });
          if (
            transition.action === 'ENTERED'
              ? person.room_entry_alerts
              : person.room_exit_alerts
          ) {
            const alert = await tx.alert.create({
              data: {
                event_id: row.id,
                alert_type: `ROOM_${transition.action}`,
                message: transition.message,
                camera_id: camera.id,
                severity: 'LOW',
              },
            });
            await tx.personRoomMovement.update({
              where: { id: row.id },
              data: { alert_id: alert.id },
            });
            notices.push({
              person_id: person.id,
              person_name: person.name,
              camera_id: camera.id,
              alert_id: alert.id,
              alert_type: alert.alert_type,
              message: transition.message,
              confidence,
              timestamp: timestamp.toISOString(),
            });
          }
        }
        const state = {
          room_id: camera.group.id,
          room_name: camera.group.name,
          camera_id: camera.id,
          inside,
          last_seen: timestamp,
          changed_at: timestamp,
        };
        await tx.personRoomState.upsert({
          where: { person_id: person.id },
          create: { person_id: person.id, ...state },
          update: state,
        });
        return notices;
      }),
    );
  }

  roomMovements(personId?: string) {
    return this.prisma.personRoomMovement.findMany({
      where: personId ? { person_id: personId } : {},
      include: { person: { select: { name: true } } },
      orderBy: { timestamp: 'desc' },
      take: 200,
    });
  }

  async observeFace(payload: FaceObservationPayload) {
    const timestamp = this.sourceTime(payload?.timestamp);
    if (
      !timestamp ||
      typeof payload?.person_id !== 'string' ||
      !payload.person_id ||
      typeof payload?.camera_id !== 'string' ||
      !payload.camera_id ||
      payload.is_known !== true ||
      payload.confirmed !== true ||
      payload.quality_ok !== true ||
      typeof payload.confidence !== 'number' ||
      !Number.isFinite(payload.confidence)
    ) {
      return;
    }

    const personId = payload.person_id;
    const cameraId = payload.camera_id;
    const confidence = payload.confidence;

    await this.enqueuePersonTask(`face:${personId}`, async () => {
      const [person, camera] = await Promise.all([
        this.prisma.person.findUnique({ where: { id: personId } }),
        this.prisma.camera.findUnique({ where: { id: cameraId } }),
      ]);
      if (
        !person?.attendance_enabled ||
        !camera?.face_enabled ||
        camera.attendance_role === 'OFF' ||
        confidence < camera.face_match_threshold
      ) {
        return;
      }
      const days = attendanceDays(
        timestamp,
        person.attendance_timezone,
        person.shift_start_minute,
        person.shift_end_minute,
      );
      const receipt = createHash('sha256')
        .update(`${person.id}/${camera.id}/${timestamp.toISOString()}`)
        .digest('hex');
      await this.prisma.$transaction(async (tx) => {
        // Serializes observations from different cameras for the same participant.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${person.id}))`;
        const accepted = await tx.attendanceReceipt.createMany({
          data: [{ id: receipt, timestamp }],
          skipDuplicates: true,
        });
        if (!accepted.count) return;
        for (const mode of ['DAILY', 'SHIFT'] as const) {
          const day = mode === 'DAILY' ? days.daily : days.shift;
          const where = {
            person_id_day_mode: { person_id: person.id, day, mode },
          };
          const old = await tx.attendanceRecord.findUnique({ where });
          const entry = camera.attendance_role === 'ENTRY' ? timestamp : null;
          const exit = camera.attendance_role === 'EXIT' ? timestamp : null;
          const earlier = (a: Date | null, b: Date | null) =>
            !a ? b : !b ? a : a < b ? a : b;
          const later = (a: Date | null, b: Date | null) =>
            !a ? b : !b ? a : a > b ? a : b;
          if (!old) {
            await tx.attendanceRecord.create({
              data: {
                person_id: person.id,
                day,
                mode,
                timezone: person.attendance_timezone,
                shift_start_minute: person.shift_start_minute,
                shift_end_minute: person.shift_end_minute,
                first_seen: timestamp,
                last_seen: timestamp,
                entry_at: entry,
                exit_at: exit,
                camera_ids: [camera.id],
              },
            });
          } else {
            await tx.attendanceRecord.update({
              where,
              data: {
                first_seen: earlier(old.first_seen, timestamp)!,
                last_seen: later(old.last_seen, timestamp)!,
                entry_at: earlier(old.entry_at, entry),
                exit_at: later(old.exit_at, exit),
                camera_ids: Array.from(new Set([...old.camera_ids, camera.id])),
                observations: { increment: 1 },
                review_status: 'PENDING',
                reviewed_by: null,
                reviewed_at: null,
                review_note: null,
                revision: { increment: 1 },
              },
            });
          }
        }
      });
    });
  }

  listAttendance(day: string, mode: string) {
    return this.prisma.attendanceRecord.findMany({
      where: { day, mode },
      include: { person: { select: { name: true } } },
      orderBy: { first_seen: 'asc' },
      take: 1000,
    });
  }

  async review(
    id: string,
    revision: number,
    status: string,
    note: string,
    userId: string,
  ) {
    if (!note.trim())
      throw new BadRequestException('A review note is required');
    const result = await this.prisma.attendanceRecord.updateMany({
      where: { id, revision },
      data: {
        review_status: status,
        review_note: note.trim(),
        reviewed_by: userId,
        reviewed_at: new Date(),
        revision: { increment: 1 },
      },
    });
    if (!result.count)
      throw new ConflictException(
        'Attendance changed; refresh and review the latest observations',
      );
    return { updated: true };
  }

  async count(payload: CountObservationPayload) {
    const timestamp = this.sourceTime(payload?.timestamp);
    if (
      !timestamp ||
      typeof payload?.count !== 'number' ||
      !Number.isInteger(payload.count) ||
      payload.count < 0 ||
      payload.count > 100000 ||
      typeof payload.camera_id !== 'string'
    )
      return;
    const camera = await this.prisma.camera.findUnique({
      where: { id: payload.camera_id },
    });
    if (!camera?.count_enabled) return;
    // One sample per five-second source-time bucket, duplicate engine deliveries are idempotent.
    timestamp.setTime(Math.floor(timestamp.getTime() / 5000) * 5000);
    await this.prisma.personCountSample.createMany({
      data: [{ camera_id: camera.id, timestamp, count: payload.count }],
      skipDuplicates: true,
    });
  }

  async counts() {
    const cameras = await this.prisma.camera.findMany({
      where: { count_enabled: true },
      select: {
        id: true,
        name: true,
        status: true,
        countSamples: { orderBy: { timestamp: 'desc' }, take: 1 },
      },
    });
    return cameras.map(({ countSamples, ...camera }) => ({
      ...camera,
      sample: countSamples[0] ?? null,
      stale:
        camera.status !== 'ONLINE' ||
        !countSamples[0] ||
        Date.now() - countSamples[0].timestamp.getTime() > 30000,
    }));
  }

  async journey(payload: JourneyObservationPayload) {
    const timestamp = this.sourceTime(payload?.timestamp);
    if (
      !timestamp ||
      typeof payload.camera_id !== 'string' ||
      payload.camera_id.length > 200 ||
      typeof payload.matched_camera !== 'string' ||
      payload.matched_camera.length > 200 ||
      typeof payload.track_id !== 'string' ||
      payload.track_id.length > 200 ||
      typeof payload.global_id !== 'string' ||
      payload.global_id.length > 200 ||
      typeof payload.model !== 'string' ||
      payload.model.length > 200 ||
      typeof payload.similarity !== 'number' ||
      !Number.isFinite(payload.similarity) ||
      payload.similarity < 0 ||
      payload.similarity > 1 ||
      payload.camera_id === payload.matched_camera
    )
      return;
    const cameras = await this.prisma.camera.findMany({
      where: { id: { in: [payload.camera_id, payload.matched_camera] } },
    });
    if (
      cameras.length !== 2 ||
      cameras.some((c) => !c.reid_enabled || !c.reid_group) ||
      cameras[0].reid_group !== cameras[1].reid_group
    )
      return;
    await this.prisma.personJourney.createMany({
      data: [
        {
          global_id: payload.global_id,
          camera_id: payload.camera_id,
          previous_camera_id: payload.matched_camera,
          track_id: payload.track_id,
          similarity: payload.similarity,
          model: payload.model,
          timestamp,
        },
      ],
      skipDuplicates: true,
    });
  }

  async journeys() {
    const [rows, cameras] = await Promise.all([
      this.prisma.personJourney.findMany({
        orderBy: { timestamp: 'desc' },
        take: 200,
      }),
      this.prisma.camera.findMany({ select: { id: true, name: true } }),
    ]);
    const names = new Map(cameras.map((c) => [c.id, c.name]));
    return rows.map((r) => ({
      ...r,
      camera_name: names.get(r.camera_id) ?? 'Deleted camera',
      previous_camera_name: names.get(r.previous_camera_id) ?? 'Deleted camera',
      status: 'CANDIDATE',
    }));
  }
}
