import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

async function loadTsModule(relPath) {
  const source = readFileSync(new URL(relPath, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
}

const routeAuth = await loadTsModule('../src/lib/route-auth.ts');
const timeUtils = await loadTsModule('../src/lib/time-utils.ts');
const alertRuleContract = await loadTsModule('../src/lib/alert-rule-contract.ts');
const csvImport = await loadTsModule('../src/lib/csv-import.ts');

function fakeJwt(exp) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: 'u1', role: 'ADMIN', exp })).toString('base64url');
  return `${header}.${payload}.sig`;
}

test('route-auth protects dashboard prefixes and keeps public landing routes open', () => {
  assert.equal(routeAuth.isProtectedDashboardPath('/'), false);
  assert.equal(routeAuth.isProtectedDashboardPath('/about'), false);
  assert.equal(routeAuth.isProtectedDashboardPath('/contact'), false);
  assert.equal(routeAuth.isProtectedDashboardPath('/auth/callback'), false);
  assert.equal(routeAuth.isProtectedDashboardPath('/dashboard'), true);
  assert.equal(routeAuth.isProtectedDashboardPath('/people-operations'), true);
  assert.equal(routeAuth.isProtectedDashboardPath('/camera-groups/123'), true);
  assert.equal(routeAuth.isProtectedDashboardPath('/escalation'), true);
  assert.equal(routeAuth.isProtectedDashboardPath('/training'), true);
  assert.equal(routeAuth.isAuthRoute('/login'), true);
  assert.equal(routeAuth.isAuthRoute('/dashboard'), false);
});

test('route-auth rejects expired/malformed JWTs and neutralizes open redirects', () => {
  const now = 1_700_000_000;
  assert.equal(routeAuth.isJwtExpiredOrMalformed(undefined, now), true);
  assert.equal(routeAuth.isJwtExpiredOrMalformed('not-a-jwt', now), true);
  assert.equal(routeAuth.isJwtExpiredOrMalformed(fakeJwt(now - 1), now), true);
  assert.equal(routeAuth.isJwtExpiredOrMalformed(fakeJwt(now + 60), now), false);

  assert.equal(routeAuth.sanitizeNextPath('//evil.com'), '/dashboard');
  assert.equal(routeAuth.sanitizeNextPath('/\\evil.com'), '/dashboard');
  assert.equal(routeAuth.sanitizeNextPath('https://evil.com/phish'), '/dashboard');
  assert.equal(routeAuth.sanitizeNextPath('/login?next=/dashboard'), '/dashboard');
  assert.equal(routeAuth.sanitizeNextPath('/alerts?status=PENDING'), '/alerts?status=PENDING');
});

test('parseTimeMinutes handles HH:mm and HH:mm:ss accurately and rejects invalid inputs', () => {
  assert.equal(timeUtils.parseTimeMinutes('00:05'), 5);
  assert.equal(timeUtils.parseTimeMinutes('09:30:00'), 570);
  assert.equal(timeUtils.parseTimeMinutes('23:59:59'), 1439);
  assert.throws(() => timeUtils.parseTimeMinutes('25:00'));
  assert.throws(() => timeUtils.parseTimeMinutes('12:75'));
  assert.throws(() => timeUtils.parseTimeMinutes('invalid'));
  assert.equal(timeUtils.tryParseTimeMinutes('bad'), null);
});

test('alertRuleToApi emits backend DTO fields cooldown_sec, actions record, and schedule objects', () => {
  const payload = alertRuleContract.alertRuleToApi({
    name: ' Night Intrusion ',
    camera_id: 'cam-1',
    zone_id: '',
    object_type: 'person',
    alert_type: 'INTRUSION',
    severity: 'CRITICAL',
    schedule_mode: 'SCHEDULED',
    cooldown_sec: 120,
    actions: { email: true, notify: false, webhook: true },
    schedule_days: [1, 5],
    schedule_start_time: '22:00',
    schedule_end_time: '06:00',
    enabled: true,
  });

  assert.equal(payload.name, 'Night Intrusion');
  assert.equal(payload.cooldown_sec, 120);
  assert.deepEqual(payload.actions, { email: true, webhook: true });
  assert.deepEqual(payload.schedules, [
    { day_of_week: 1, start_time: '22:00', end_time: '06:00' },
    { day_of_week: 5, start_time: '22:00', end_time: '06:00' },
  ]);
  assert.equal('cooldown_seconds' in payload, false);
});

test('parseCsvRecords parses RFC-4180 quoted commas, escaped quotes, and BOM', () => {
  const csv = '\uFEFFname,rtsp_url,location\r\n"Gate ""North"", Cam 1",rtsp://10.0.0.10/h264,"Building A, Floor 2"\r\n';
  const rows = csvImport.parseCsvRecords(csv);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    name: 'Gate "North", Cam 1',
    rtsp_url: 'rtsp://10.0.0.10/h264',
    location: 'Building A, Floor 2',
  });
});
