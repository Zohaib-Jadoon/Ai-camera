export function isFireType(value: unknown): boolean {
  return typeof value === 'string' && /^(?:DETECTION_)?(?:FIRE|FLAME|SMOKE|LIGHTER|OPEN FLAME|BURNING FLAME|LIGHTER FLAME)(?:_DETECTED|_ALERT)?$/i.test(value);
}

export function corroboratedFire(payload: { fire_verified?: boolean; fire_verification?: { method?: string; frames?: number; duration_ms?: number; changes?: number } }): boolean {
  const proof = payload.fire_verification;
  return payload.fire_verified === true && proof?.method === 'fire_temporal_roi_v1' &&
    Number.isInteger(proof.frames) && (proof.frames ?? 0) >= 4 &&
    Number.isFinite(proof.duration_ms) && (proof.duration_ms ?? 0) >= 600 &&
    Number.isInteger(proof.changes) && (proof.changes ?? 0) >= 2;
}
