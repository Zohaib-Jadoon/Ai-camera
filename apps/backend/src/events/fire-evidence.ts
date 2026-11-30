export function isFireLabel(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    /^(?:DETECTION_)?(?:FIRE|FLAME|SMOKE|LIGHTER|OPEN FLAME|BURNING FLAME|LIGHTER FLAME)(?:_DETECTED|_ALERT)?$/i.test(
      value,
    )
  );
}

export function hasFireEvidence(payload: any): boolean {
  const proof = payload?.fire_verification;
  return (
    payload?.fire_verified === true &&
    proof?.method === 'fire_temporal_roi_v1' &&
    Number.isInteger(proof.frames) &&
    proof.frames >= 4 &&
    Number.isFinite(proof.duration_ms) &&
    proof.duration_ms >= 600 &&
    Number.isInteger(proof.changes) &&
    proof.changes >= 2 &&
    proof.changes < proof.frames &&
    Number.isFinite(proof.roi_score) &&
    proof.roi_score >= 0.7 &&
    proof.roi_score <= 1 &&
    Number.isFinite(proof.negative_score) &&
    proof.negative_score >= 0 &&
    proof.negative_score <= 1 &&
    proof.roi_score - proof.negative_score >= 0.15 &&
    Number.isFinite(payload.confidence) &&
    payload.confidence >= 0.65 &&
    payload.confidence <= 1 &&
    Number.isFinite(Date.parse(payload.timestamp)) &&
    Math.abs(Date.now() - Date.parse(payload.timestamp)) <= 60000
  );
}
