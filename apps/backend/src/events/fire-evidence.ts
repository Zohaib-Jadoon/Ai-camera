export function isFireLabel(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    /^(?:DETECTION_)?(?:FIRE|FLAME|SMOKE|LIGHTER|OPEN FLAME|BURNING FLAME|LIGHTER FLAME)(?:_DETECTED|_ALERT)?$/i.test(
      value,
    )
  );
}

export function hasFireEvidence(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const p = payload as Record<string, unknown>;
  const rawProof = p.fire_verification;
  if (!rawProof || typeof rawProof !== 'object') return false;
  const proof = rawProof as Record<string, unknown>;
  const frames = proof.frames;
  const durationMs = proof.duration_ms;
  const changes = proof.changes;
  const roiScore = proof.roi_score;
  const negativeScore = proof.negative_score;
  const confidence = p.confidence;
  const timestampMs =
    typeof p.timestamp === 'string' ? Date.parse(p.timestamp) : NaN;
  return (
    p.fire_verified === true &&
    proof.method === 'fire_temporal_roi_v1' &&
    typeof frames === 'number' &&
    Number.isInteger(frames) &&
    frames >= 4 &&
    typeof durationMs === 'number' &&
    Number.isFinite(durationMs) &&
    durationMs >= 600 &&
    typeof changes === 'number' &&
    Number.isInteger(changes) &&
    changes >= 2 &&
    changes < frames &&
    typeof roiScore === 'number' &&
    Number.isFinite(roiScore) &&
    roiScore >= 0.7 &&
    roiScore <= 1 &&
    typeof negativeScore === 'number' &&
    Number.isFinite(negativeScore) &&
    negativeScore >= 0 &&
    negativeScore <= 1 &&
    roiScore - negativeScore >= 0.15 &&
    typeof confidence === 'number' &&
    Number.isFinite(confidence) &&
    confidence >= 0.65 &&
    confidence <= 1 &&
    Number.isFinite(timestampMs) &&
    Math.abs(Date.now() - timestampMs) <= 60000
  );
}
