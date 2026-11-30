// Integration test using synthetic fixtures inside one transaction that ALWAYS rolls back.
// Run from apps/backend after npm run build: node scripts/test-people-operations.cjs
require('dotenv').config({ quiet: true });
const assert = require('node:assert/strict');
const { PrismaClient } = require('../node_modules/@prisma/client');
const { PeopleOperationsService } = require('../dist/src/people-operations/people-operations.service');
const { FacesService } = require('../dist/src/faces/faces.service');
const { UpdatePersonDto } = require('../dist/src/faces/dto/create-person.dto');
const prisma = new PrismaClient();
const rollback = new Error('ROLLBACK_SYNTHETIC_PEOPLE_TEST');

async function run() {
  let passed = false;
  try {
    await prisma.$transaction(async (tx) => {
      const serviceDb = new Proxy(tx, { get(target, key) {
        return key === '$transaction' ? (callback) => callback(tx) : target[key];
      } });
      const service = new PeopleOperationsService(serviceDb);
      const camera = await tx.camera.create({ data: { name: 'SYNTHETIC entry', rtsp_url: 'rtsp://127.0.0.1/test-not-opened', status: 'ONLINE', attendance_role: 'ENTRY', reid_enabled: true, reid_group: 'synthetic' } });
      const exit = await tx.camera.create({ data: { name: 'SYNTHETIC exit', rtsp_url: 'rtsp://127.0.0.1/test-not-opened', status: 'ONLINE', attendance_role: 'EXIT', reid_enabled: true, reid_group: 'synthetic' } });
      const person = await tx.person.create({ data: { name: 'SYNTHETIC participant', attendance_enabled: true } });
      const timestamp = new Date(Date.now() - 60000).toISOString();
      const source = { camera_id: camera.id, person_id: person.id, is_known: true, confirmed: true, quality_ok: true, confidence: .9, timestamp };
      await service.observeFace(source);
      await service.observeFace(source);
      let records = await tx.attendanceRecord.findMany({ where: { person_id: person.id } });
      assert.equal(records.length, 2);
      assert.ok(records.every((r) => r.observations === 1));
      const row = records[0];
      await service.review(row.id, row.revision, 'CONFIRMED', 'Synthetic integration review', 'synthetic-reviewer');
      await assert.rejects(service.review(row.id, row.revision, 'CONFIRMED', 'Stale review', 'synthetic-reviewer'));
      await service.observeFace({ ...source, camera_id: exit.id, timestamp: new Date().toISOString() });
      records = await tx.attendanceRecord.findMany({ where: { person_id: person.id } });
      assert.ok(records.every((r) => r.observations === 2 && r.review_status === 'PENDING' && r.entry_at && r.exit_at && r.exit_at > r.entry_at));
      await service.count({ camera_id: camera.id, count: 0, timestamp });
      await service.count({ camera_id: camera.id, count: 0, timestamp });
      assert.equal(await tx.personCountSample.count({ where: { camera_id: camera.id } }), 1);
      await service.journey({ camera_id: exit.id, matched_camera: camera.id, global_id: 'synthetic-journey', track_id: 'synthetic-track', similarity: .9, model: 'synthetic-test-vector', timestamp });
      assert.equal(await tx.personJourney.count({ where: { camera_id: exit.id } }), 1);
      const roomA = await tx.cameraGroup.create({ data: { name: 'SYNTHETIC Room A' } });
      const roomB = await tx.cameraGroup.create({ data: { name: 'SYNTHETIC Room B' } });
      await tx.camera.update({ where: { id: camera.id }, data: { group_id: roomA.id, movement_role: 'INSIDE' } });
      await tx.camera.update({ where: { id: exit.id }, data: { group_id: roomB.id, movement_role: 'INSIDE' } });
      await tx.person.update({ where: { id: person.id }, data: { room_entry_alerts: true, room_exit_alerts: true, room_camera_ids: [camera.id, exit.id] } });
      const start = Date.now() - 45000;
      const roomSource = { ...source, timestamp: new Date(start).toISOString() };
      const first = await service.observeRoomFace(roomSource);
      assert.equal(first.length, 1);
      assert.equal(first[0].alert_type, 'ROOM_ENTERED');
      assert.equal((await service.observeRoomFace(roomSource)).length, 0);
      const handoff = await service.observeRoomFace({ ...roomSource, camera_id: exit.id, timestamp: new Date(start + 15000).toISOString() });
      assert.deepEqual(handoff.map((r) => r.alert_type), ['ROOM_LEFT', 'ROOM_ENTERED']);
      assert.equal(await tx.personRoomMovement.count({ where: { person_id: person.id } }), 3);
      assert.equal(await tx.alert.count({ where: { event_id: { in: (await tx.personRoomMovement.findMany({ where: { person_id: person.id } })).map((r) => r.id) } } }), 3);
      assert.equal((await tx.personRoomState.findUnique({ where: { person_id: person.id } })).room_id, roomB.id);
      // Different people in the same camera do not share a cooldown or state.
      const secondPerson = await tx.person.create({ data: { name: 'SYNTHETIC second participant', room_entry_alerts: true, room_camera_ids: [exit.id] } });
      assert.equal((await service.observeRoomFace({ ...roomSource, camera_id: exit.id, person_id: secondPerson.id })).length, 1);
      // Turning off preferences takes effect on the next observation, independent of engine caches.
      await tx.person.update({ where: { id: person.id }, data: { room_entry_alerts: false, room_exit_alerts: false } });
      assert.equal((await service.observeRoomFace({ ...roomSource, timestamp: new Date().toISOString() })).length, 0);
      const faces = new FacesService(serviceDb);
      // Match the actual ValidationPipe shape, including omitted optional fields.
      await faces.updatePerson(person.id, Object.assign(new UpdatePersonDto(), { room_entry_alerts: false, room_exit_alerts: false, room_camera_ids: [], room_cooldown_sec: 10 }));
      await tx.person.update({ where: { id: person.id }, data: { room_camera_ids: [camera.id, exit.id] } });
      await assert.rejects(faces.updatePerson(person.id, { room_entry_alerts: true, room_camera_ids: [] }), /Select at least one/);
      await assert.rejects(faces.updatePerson(person.id, { room_entry_alerts: true }), /Enroll a clear face/);
      await tx.faceEmbedding.create({ data: { person_id: person.id, embedding_vector: Array(512).fill(0) } });
      await faces.updatePerson(person.id, Object.assign(new UpdatePersonDto(), { room_entry_alerts: true }));
      assert.equal(await tx.personRoomState.count({ where: { person_id: person.id } }), 0);
      await tx.camera.update({ where: { id: camera.id }, data: { movement_role: 'OFF' } });
      await assert.rejects(faces.updatePerson(person.id, { room_exit_alerts: true }), /Every selected camera/);
      const vector = Array(512).fill(0); vector[0] = 2;
      const enrollment = await faces.saveEnrollment(person.id, vector, 'synthetic-photo-never-committed');
      const duplicate = await faces.saveEnrollment(person.id, vector, 'synthetic-photo-never-committed');
      assert.equal(enrollment.id, duplicate.id);
      assert.equal(duplicate.duplicate, true);
      assert.equal((await tx.person.findUnique({ where: { id: person.id } })).photo_url, 'synthetic-photo-never-committed');
      assert.equal((await tx.faceEmbedding.findUnique({ where: { id: enrollment.id } })).embedding_vector[0], 1);
      await assert.rejects(faces.saveEnrollment(person.id, [NaN]), /512-dimensional/);
      await assert.rejects(faces.saveEnrollment(person.id, Array(512).fill(0)), /empty/);
      const created = await faces.createEnrolledPerson({ name: 'SYNTHETIC atomic enrollment' }, 'synthetic-photo', vector);
      assert.equal(created._count.faceEmbeddings, 1);
      assert.equal(created.photo_url, 'synthetic-photo');
      passed = true;
      throw rollback;
    }, { timeout: 15000 });
  } catch (error) {
    if (error !== rollback) throw error;
  } finally { await prisma.$disconnect(); }
  assert.equal(passed, true);
  console.log('PASS: PostgreSQL attendance, duplicate delivery, review concurrency, counts, journeys, room transitions, atomic alerts and person opt-in; all synthetic fixtures rolled back.');
}
run().catch(() => { console.error('People operations integration test failed (fixtures rolled back).'); process.exitCode = 1; });
