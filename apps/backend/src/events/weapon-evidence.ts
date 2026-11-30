const WEAPONS = new Set([
  'weapon',
  'gun',
  'handgun',
  'pistol',
  'rifle',
  'firearm',
  'knife',
  'sword',
  'blade',
  'dagger',
  'machete',
]);
export const EVERYDAY_OBJECTS = new Set([
  'scissors',
  'bat',
  'baseball bat',
  'axe',
  'toy gun',
  'cell phone',
  'remote control',
  'power drill',
  'hair dryer',
  'stapler',
  'flashlight',
  'wallet',
  'keys',
  'pen',
  'eyeglasses',
  'bottle',
  'cup',
  'game controller',
]);
for (const label of [
  'red object',
  'orange object',
  'red clothing',
  'orange clothing',
  'wooden furniture',
  'human skin',
  'led light',
  'lamp',
  'reflection',
  'lighter',
])
  EVERYDAY_OBJECTS.add(label);
export function isWeaponLabel(label: unknown): boolean {
  return typeof label === 'string' && WEAPONS.has(label.toLowerCase());
}
export function hasWeaponEvidence(payload: any): boolean {
  const proof = payload?.verification;
  const timestamp = Date.parse(payload?.timestamp);
  return (
    payload?.weapon_verified === true &&
    proof?.method === 'temporal_roi_v1' &&
    Number.isInteger(proof.frames) &&
    proof.frames >= 3 &&
    Number.isFinite(proof.duration_ms) &&
    proof.duration_ms >= 250 &&
    Number.isFinite(proof.roi_score) &&
    proof.roi_score >= 0.6 &&
    proof.roi_score <= 1 &&
    Number.isFinite(proof.negative_score) &&
    proof.negative_score >= 0 &&
    proof.negative_score <= 1 &&
    proof.roi_score - proof.negative_score >= 0.12 &&
    Number.isFinite(payload.confidence) &&
    payload.confidence >= 0.5 &&
    payload.confidence <= 1 &&
    Number.isFinite(timestamp) &&
    Math.abs(Date.now() - timestamp) <= 60000
  );
}
