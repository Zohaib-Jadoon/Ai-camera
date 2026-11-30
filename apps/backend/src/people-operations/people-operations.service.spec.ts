import { PeopleOperationsService } from './people-operations.service';
import { attendanceDays } from './attendance-time';
import { validate } from 'class-validator';
import { UpdateCameraDto } from '../camera/dto/update-camera.dto';

describe('attendance calendar', () => {
  it('uses the participant timezone, not server timezone', () => {
    expect(
      attendanceDays(
        new Date('2026-09-14T20:30:00Z'),
        'Asia/Karachi',
        540,
        1020,
      ).daily,
    ).toBe('2026-09-15');
  });
  it('assigns post-midnight exits to the previous overnight shift', () => {
    expect(
      attendanceDays(
        new Date('2026-01-01T00:30:00Z'),
        'Asia/Karachi',
        1320,
        360,
      ),
    ).toEqual({ daily: '2026-01-01', shift: '2025-12-31' });
  });
  it('handles daylight-saving timezone dates', () => {
    expect(
      attendanceDays(
        new Date('2026-11-01T06:30:00Z'),
        'America/New_York',
        1320,
        360,
      ).shift,
    ).toBe('2026-10-31');
  });
});

describe('people operations', () => {
  let db: any;
  let service: PeopleOperationsService;
  let payload: any;
  beforeEach(() => {
    db = {
      person: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'person',
          attendance_enabled: true,
          attendance_timezone: 'Asia/Karachi',
          shift_start_minute: 540,
          shift_end_minute: 1020,
        }),
      },
      camera: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'camera',
          face_enabled: true,
          face_match_threshold: 0.6,
          attendance_role: 'ENTRY',
          count_enabled: true,
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      attendanceReceipt: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      attendanceRecord: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      personCountSample: { createMany: jest.fn() },
      personJourney: { createMany: jest.fn() },
      $executeRaw: jest.fn(),
    };
    db.$transaction = jest.fn((callback) => callback(db));
    service = new PeopleOperationsService(db);
    payload = {
      camera_id: 'camera',
      person_id: 'person',
      is_known: true,
      confirmed: true,
      quality_ok: true,
      confidence: 0.9,
      timestamp: new Date().toISOString(),
    };
  });
  it('creates daily and shift records from eligible enrolled face observations', async () => {
    await service.observeFace(payload);
    expect(db.attendanceRecord.create).toHaveBeenCalledTimes(2);
    expect(db.attendanceRecord.create.mock.calls[0][0].data).toMatchObject({
      mode: 'DAILY',
      camera_ids: ['camera'],
    });
    expect(db.$executeRaw).toHaveBeenCalled();
  });
  it.each(['confirmed', 'quality_ok', 'is_known'])(
    'rejects missing %s evidence',
    async (field) => {
      await service.observeFace({ ...payload, [field]: false });
      expect(db.$transaction).not.toHaveBeenCalled();
    },
  );
  it('does not enroll everyone automatically', async () => {
    db.person.findUnique.mockResolvedValue({ attendance_enabled: false });
    await service.observeFace(payload);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('rejects disabled cameras and insufficient similarity', async () => {
    await service.observeFace({ ...payload, confidence: 0.5 });
    db.camera.findUnique.mockResolvedValue({ attendance_role: 'OFF' });
    await service.observeFace(payload);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('is idempotent for replayed source observations', async () => {
    db.attendanceReceipt.createMany.mockResolvedValue({ count: 0 });
    await service.observeFace(payload);
    expect(db.attendanceRecord.create).not.toHaveBeenCalled();
  });
  it('preserves out-of-order first sightings and invalidates prior reviews', async () => {
    db.attendanceRecord.findUnique.mockResolvedValue({
      first_seen: new Date(Date.now() + 1000),
      last_seen: new Date(Date.now() + 1000),
      entry_at: null,
      exit_at: null,
      camera_ids: ['other'],
    });
    await service.observeFace(payload);
    expect(db.attendanceRecord.update.mock.calls[0][0].data).toMatchObject({
      first_seen: new Date(payload.timestamp),
      review_status: 'PENDING',
      reviewed_by: null,
      revision: { increment: 1 },
      camera_ids: ['other', 'camera'],
    });
  });
  it('does not silently overwrite a review of stale observations', async () => {
    db.attendanceRecord.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      service.review(
        'id',
        1,
        'CONFIRMED',
        'Reviewed camera footage',
        'reviewer',
      ),
    ).rejects.toThrow('Attendance changed');
  });
  it('rejects blank reviewer explanations', async () => {
    await expect(
      service.review('id', 1, 'CONFIRMED', ' ', 'reviewer'),
    ).rejects.toThrow('review note');
  });
  it('persists zero people but rejects negative, stale, and invalid counts', async () => {
    await service.count({ ...payload, count: 0 });
    expect(db.personCountSample.createMany).toHaveBeenCalledTimes(1);
    for (const count of [-1, 1.1, NaN])
      await service.count({ ...payload, count });
    await service.count({ ...payload, count: 2, timestamp: 'invalid' });
    expect(db.personCountSample.createMany).toHaveBeenCalledTimes(1);
  });
  it('marks offline and old counts unknown rather than showing a live zero', async () => {
    db.camera.findMany.mockResolvedValue([
      {
        id: 'a',
        name: 'A',
        status: 'OFFLINE',
        countSamples: [{ count: 0, timestamp: new Date() }],
      },
    ]);
    expect((await service.counts())[0].stale).toBe(true);
  });
  it('refuses cross-group appearance matching on the backend too', async () => {
    db.camera.findMany.mockResolvedValue([
      { reid_enabled: true, reid_group: 'a' },
      { reid_enabled: true, reid_group: 'b' },
    ]);
    await service.journey({
      ...payload,
      global_id: 'g',
      matched_camera: 'other',
      track_id: 't',
      model: 'osnet',
      similarity: 0.9,
    });
    expect(db.personJourney.createMany).not.toHaveBeenCalled();
  });
  it('validates camera profile limits and boolean payloads', async () => {
    const dto = Object.assign(new UpdateCameraDto(), {
      face_enabled: 'true',
      face_det_size: 999,
      face_match_threshold: 2,
      face_min_pixels: 0,
    });
    expect(await validate(dto)).toHaveLength(4);
  });
});
