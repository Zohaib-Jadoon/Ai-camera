import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const { outputText } = ts.transpileModule(readFileSync(new URL('../src/lib/alert-priority.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
});
const { alertCooldownMs, prioritizeAlerts, threatDedupeKey } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
const alert = (dedupeKey, severity = 'CRITICAL', id = dedupeKey) => ({ dedupeKey, severity, id });

test('gun and knife cooldown keys are separate on the same camera', () => {
  assert.notEqual(threatDedupeKey('cam', 'WEAPON', 'firearm'), threatDedupeKey('cam', 'WEAPON', 'blade'));
  assert.equal(threatDedupeKey('cam', 'FIRE', 'FIRE'), 'cam-FIRE');
});

test('urgent repeat cooldown is short without changing routine and visitor cooldowns', () => {
  assert.equal(alertCooldownMs('CRITICAL', 'WEAPON'), 2000);
  assert.equal(alertCooldownMs('HIGH', 'FALL'), 2000);
  assert.equal(alertCooldownMs('MEDIUM', 'HAND'), 15000);
  assert.equal(alertCooldownMs('LOW', 'UNKNOWN_FACE'), 60000);
});
test('routine notices cannot evict gun, fire, and knife alerts', () => {
  const urgent = [alert('gun'), alert('fire'), alert('knife')];
  assert.deepEqual(prioritizeAlerts(urgent, alert('hand', 'MEDIUM')), urgent);
});
test('new urgent notices displace routine notices and appear first', () => {
  const result = prioritizeAlerts([alert('low', 'LOW'), alert('medium', 'MEDIUM'), alert('high', 'HIGH')], alert('fire'));
  assert.deepEqual(result.map(x => x.dedupeKey), ['fire', 'high', 'medium']);
});
test('repeat incidents refresh in place, while separate cameras stay distinct', () => {
  const result = prioritizeAlerts([alert('cam1:gun'), alert('cam2:gun')], alert('cam1:gun', 'CRITICAL', 'new'));
  assert.equal(result.length, 2);
  assert.equal(result[0].id, 'new');
  assert.equal(result[1].dedupeKey, 'cam2:gun');
});
test('a full critical stack admits the newest urgent incident', () => {
  assert.deepEqual(prioritizeAlerts([alert('a'), alert('b'), alert('c')], alert('d')).map(x => x.dedupeKey), ['d', 'a', 'b']);
});
