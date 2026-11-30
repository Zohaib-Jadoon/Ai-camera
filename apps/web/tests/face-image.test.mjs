import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const load = async (path) => {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
};
const { prepareFaceImage } = await load('../src/lib/face-image.ts');
const { isWeaponType, corroboratedWeapon } = await load('../src/lib/weapon-alert.ts');
const { isFireType, corroboratedFire } = await load('../src/lib/fire-alert.ts');

test('fire UI rejects legacy single-frame alerts and does not confuse firearms with fire', () => {
  for (const type of ['fire', 'FIRE_DETECTED', 'Lighter Flame', 'smoke']) assert.equal(isFireType(type), true);
  for (const type of ['firearm', 'fire truck', 'red object']) assert.equal(isFireType(type), false);
  assert.equal(corroboratedFire({ fire_verified: true }), false);
  assert.equal(corroboratedFire({ fire_verified: true, fire_verification: { method: 'fire_temporal_roi_v1', frames: 4, duration_ms: 650, changes: 2 } }), true);
  assert.equal(corroboratedFire({ fire_verified: true, fire_verification: { method: 'fire_temporal_roi_v1', frames: 4, duration_ms: 650, changes: 0 } }), false);
});
test('face preparation rejects unsupported and oversized input before decoding', async () => {
  for (const file of [{ type: 'image/svg+xml', size: 100 }, { type: 'image/jpeg', size: 0 }, { type: 'image/png', size: 11 * 1024 * 1024 }]) {
    await assert.rejects(prepareFaceImage(file));
  }
});
test('face decoding failures reject and release the temporary photo URL', async () => {
  const OriginalImage = globalThis.Image;
  const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
  let revoked = false;
  try {
    URL.createObjectURL = () => 'blob:synthetic';
    URL.revokeObjectURL = () => { revoked = true; };
    globalThis.Image = class { set src(value) { this.onerror(); } };
    await assert.rejects(prepareFaceImage({ type: 'image/png', size: 100 }), /could not be decoded/);
    assert.equal(revoked, true);
  } finally { globalThis.Image = OriginalImage; URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke; }
});
test('weapon UI never classifies toys and tools by substring', () => {
  for (const label of ['toy gun', 'battery', 'scissors', 'baseball bat', 'power drill']) assert.equal(isWeaponType(label), false);
  assert.equal(isWeaponType('WEAPON_DETECTED'), true);
  assert.equal(corroboratedWeapon({ weapon_verified: true }), false);
  assert.equal(corroboratedWeapon({ weapon_verified: true, verification: { method: 'temporal_roi_v1', frames: 3, duration_ms: 300 } }), true);
});
