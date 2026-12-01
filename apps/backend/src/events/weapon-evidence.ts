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
export function hasWeaponEvidence(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const p = payload as Record<string, unknown>;
  const rawProof = p.verification;
  if (!rawProof || typeof rawProof !== 'object') return false;
  const proof = rawProof as Record<string, unknown>;
  const frames = proof.frames;
  const durationMs = proof.duration_ms;
  const roiScore = proof.roi_score;
  const negativeScore = proof.negative_score;
  const confidence = p.confidence;
  const timestamp =
    typeof p.timestamp === 'string' ? Date.parse(p.timestamp) : NaN;
  return (
    p.weapon_verified === true &&
    proof.method === 'temporal_roi_v1' &&
    typeof frames === 'number' &&
    Number.isInteger(frames) &&
    frames >= 3 &&
    typeof durationMs === 'number' &&
    Number.isFinite(durationMs) &&
    durationMs >= 250 &&
    typeof roiScore === 'number' &&
    Number.isFinite(roiScore) &&
    roiScore >= 0.6 &&
    roiScore <= 1 &&
    typeof negativeScore === 'number' &&
    Number.isFinite(negativeScore) &&
    negativeScore >= 0 &&
    negativeScore <= 1 &&
    roiScore - negativeScore >= 0.12 &&
    typeof confidence === 'number' &&
    Number.isFinite(confidence) &&
    confidence >= 0.5 &&
    confidence <= 1 &&
    Number.isFinite(timestamp) &&
    Math.abs(Date.now() - timestamp) <= 60000
  );
}
