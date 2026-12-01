import { PrismaService } from '../prisma/prisma.service';
import { PeopleOperationsService } from './people-operations.service';
import { UpdatePersonDto } from '../faces/dto/create-person.dto';
import { UpdateCameraDto } from '../camera/dto/update-camera.dto';
import { validate } from 'class-validator';

interface MockPersonConfig {
  id: string;
  name: string;
  room_entry_alerts: boolean;
  room_exit_alerts: boolean;
  room_camera_ids: string[];
  room_cooldown_sec: number;
}

interface MockRoomCamera {
  id: string;
  name: string;
  face_enabled: boolean;
  face_match_threshold: number;
  movement_role: string;
  group_id: string;
  group: { id: string; name: string } | null;
}

interface MockRoomState {
  last_seen: Date;
  changed_at: Date;
  room_id: string;
  inside: boolean;
  [key: string]: unknown;
}

interface MockRoomDb {
  $executeRaw: jest.Mock;
  $transaction: jest.Mock;
  person: { findUnique: jest.Mock };
  camera: { findUnique: jest.Mock };
  personRoomState: {
    findUnique: jest.Mock;
    upsert: jest.Mock;
    update: jest.Mock;
  };
  personRoomMovement: { create: jest.Mock; update: jest.Mock };
  alert: { create: jest.Mock };
}

describe('named room observations', () => {
  let db: MockRoomDb;
  let service: PeopleOperationsService;
  let person: MockPersonConfig;
  let cameras: Record<string, MockRoomCamera>;
  let state: MockRoomState | null;
  let payload: Parameters<PeopleOperationsService['observeRoomFace']>[0];
  const now = new Date('2026-09-14T10:00:00Z');
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(now);
    person = {
      id: 'p',
      name: 'Alice',
      room_entry_alerts: true,
      room_exit_alerts: true,
      room_camera_ids: ['a', 'b', 'exit'],
      room_cooldown_sec: 10,
    };
    const makeCamera = (
      id: string,
      room: string,
      role = 'INSIDE',
    ): MockRoomCamera => ({
      id,
      name: id,
      face_enabled: true,
      face_match_threshold: 0.6,
      movement_role: role,
      group_id: room,
      group: { id: room, name: `Room ${room}` },
    });
    cameras = {
      a: makeCamera('a', 'A'),
      b: makeCamera('b', 'B'),
      exit: makeCamera('exit', 'A', 'EXIT'),
    };
    state = null;
    const movementCreate: jest.Mock<
      Promise<Record<string, unknown>>,
      [{ data: Record<string, unknown> }]
    > = jest.fn(({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({
        id: `m${movementCreate.mock.calls.length}`,
        ...data,
      }),
    );
    db = {
      $executeRaw: jest.fn(),
      $transaction: jest.fn(),
      person: { findUnique: jest.fn(() => Promise.resolve(person)) },
      camera: {
        findUnique: jest.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(cameras[where.id]),
        ),
      },
      personRoomState: {
        findUnique: jest.fn(() => Promise.resolve(state)),
        upsert: jest.fn(({ create }: { create: MockRoomState }) => {
          state = create;
          return Promise.resolve();
        }),
        update: jest.fn(({ data }: { data: Partial<MockRoomState> }) => {
          state = { ...(state as MockRoomState), ...data };
          return Promise.resolve();
        }),
      },
      personRoomMovement: {
        create: movementCreate,
        update: jest.fn(),
      },
      alert: {
        create: jest.fn(({ data }: { data: Record<string, unknown> }) =>
          Promise.resolve({ id: 'alert', ...data }),
        ),
      },
    };
    db.$transaction = jest.fn((callback: (tx: MockRoomDb) => unknown) =>
      callback(db),
    );
    service = new PeopleOperationsService(db as unknown as PrismaService);
    payload = {
      person_id: 'p',
      person_name: 'Untrusted name',
      camera_id: 'a',
      timestamp: new Date(now.getTime() - 40000).toISOString(),
      is_known: true,
      confirmed: true,
      quality_ok: true,
      confidence: 0.9,
    };
  });
  afterEach(() => jest.useRealTimers());
  const later = (
    p: Parameters<PeopleOperationsService['observeRoomFace']>[0],
    camera: string,
    seconds = 15,
  ) => ({
    ...p,
    camera_id: camera,
    timestamp: new Date(
      new Date(String(p.timestamp)).getTime() + seconds * 1000,
    ).toISOString(),
  });
  it('uses stored names and labels first sightings as inferred, independent of attendance', async () => {
    const result = await service.observeRoomFace(payload);
    expect(result[0].message).toContain('Alice entered Room A (inferred');
    expect(result[0].message).not.toContain('Untrusted');
    expect(result[0].alert_type).toBe('ROOM_ENTERED');
    expect(db.$executeRaw).toHaveBeenCalled();
  });
  it.each(['confirmed', 'quality_ok', 'is_known'])(
    'requires %s face evidence',
    async (key) => {
      expect(
        await service.observeRoomFace({ ...payload, [key]: false }),
      ).toEqual([]);
      expect(db.$transaction).not.toHaveBeenCalled();
    },
  );
  it('rejects anonymous, stale, invalid, future and low confidence sightings', async () => {
    for (const change of [
      { person_id: undefined },
      { timestamp: 'bad' },
      { timestamp: new Date(now.getTime() - 61000).toISOString() },
      { timestamp: new Date(now.getTime() + 61000).toISOString() },
      { confidence: 0.5 },
      { confidence: 2 },
      { confidence: NaN },
    ]) {
      expect(await service.observeRoomFace({ ...payload, ...change })).toEqual(
        [],
      );
    }
    expect(db.alert.create).not.toHaveBeenCalled();
  });
  it('requires person opt-in and selected cameras', async () => {
    person.room_entry_alerts = person.room_exit_alerts = false;
    await service.observeRoomFace(payload);
    person.room_entry_alerts = true;
    person.room_camera_ids = [];
    await service.observeRoomFace(payload);
    expect(db.alert.create).not.toHaveBeenCalled();
  });
  it('does not track unconfigured rooms or disabled recognition', async () => {
    for (const change of [
      { face_enabled: false },
      { group: null },
      { movement_role: 'OFF' },
    ]) {
      const original = cameras.a;
      cameras.a = { ...original, ...change };
      expect(await service.observeRoomFace(payload)).toEqual([]);
      cameras.a = original;
    }
  });
  it('deduplicates repeated and out-of-order observations', async () => {
    await service.observeRoomFace(payload);
    await service.observeRoomFace(payload);
    await service.observeRoomFace(later(payload, 'a'));
    await service.observeRoomFace(later(payload, 'b', 5));
    expect(db.alert.create).toHaveBeenCalledTimes(1);
  });
  it('records both departure and arrival for a fresh handoff', async () => {
    await service.observeRoomFace(payload);
    const result = await service.observeRoomFace(later(payload, 'b'));
    expect(result.map((r) => r.alert_type)).toEqual([
      'ROOM_LEFT',
      'ROOM_ENTERED',
    ]);
    expect(result[0].message).toContain(
      'left Room A (inferred: now seen in Room B',
    );
    expect(state?.room_id).toBe('B');
  });
  it('only notifies enabled directions while retaining movement evidence', async () => {
    person.room_entry_alerts = false;
    expect(await service.observeRoomFace(payload)).toEqual([]);
    const result = await service.observeRoomFace(later(payload, 'b'));
    expect(result.map((r) => r.alert_type)).toEqual(['ROOM_LEFT']);
    expect(db.personRoomMovement.create).toHaveBeenCalledTimes(3);
  });
  it('does not infer departures from old or remapped room state', async () => {
    await service.observeRoomFace(payload);
    if (!state) throw new Error('Expected room state to exist');
    state.last_seen = new Date(now.getTime() - 700000);
    state.changed_at = state.last_seen;
    const result = await service.observeRoomFace(later(payload, 'b'));
    expect(result.map((r) => r.alert_type)).toEqual(['ROOM_ENTERED']);
    cameras.b.group_id = 'changed';
    const next = await service.observeRoomFace(later(payload, 'a', 30));
    expect(next.map((r) => r.alert_type)).toEqual(['ROOM_ENTERED']);
  });
  it('debounces overlapping views and fast room flips', async () => {
    await service.observeRoomFace(payload);
    expect(await service.observeRoomFace(later(payload, 'b', 1))).toEqual([]);
    expect(await service.observeRoomFace(later(payload, 'b', 5))).toEqual([]);
    expect(db.alert.create).toHaveBeenCalledTimes(1);
  });
  it('deduplicates exit-camera sightings without claiming verified direction', async () => {
    await service.observeRoomFace(payload);
    const result = await service.observeRoomFace(later(payload, 'exit'));
    expect(result[0].message).toContain('direction not verified');
    expect(await service.observeRoomFace(later(payload, 'exit', 30))).toEqual(
      [],
    );
    expect(state?.inside).toBe(false);
  });
  it('does not fabricate an exit when no new camera sighting arrives', async () => {
    await service.observeRoomFace(payload);
    jest.advanceTimersByTime(3600000);
    expect(db.alert.create).toHaveBeenCalledTimes(1);
  });
  it('validates selectors, deduplication and cooldown bounds', async () => {
    expect(
      await validate(
        Object.assign(new UpdatePersonDto(), {
          room_camera_ids: ['bad', 'bad'],
          room_cooldown_sec: 0,
          room_entry_alerts: 'yes',
        }),
      ),
    ).toHaveLength(3);
    expect(
      await validate(
        Object.assign(new UpdateCameraDto(), {
          group_id: 'bad',
          movement_role: 'MAGIC',
        }),
      ),
    ).toHaveLength(2);
  });
});
