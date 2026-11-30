type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
const rank: Record<Severity, number> = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };

/** A gun notice must not suppress a different blade incident on the same camera. */
export function threatDedupeKey(cameraId: string | undefined, objectType: string, family?: string): string {
  const kind = family === 'firearm' || family === 'blade' ? family : objectType;
  return `${cameraId || 'global'}-${kind}`;
}

/** Only repeat notices are cooled down; the first alert is always immediate. */
export function alertCooldownMs(severity: Severity, objectType?: string): number {
  if (severity === 'CRITICAL' || severity === 'HIGH') return 2000;
  return objectType?.includes('UNKNOWN_FACE') ? 60000 : 15000;
}

/** Keep urgent notices visible under routine traffic; refresh matching incidents. */
export function prioritizeAlerts<T extends { severity: Severity; dedupeKey?: string }>(
  current: T[], incoming: T,
): T[] {
  const distinct = current.filter((item) => !incoming.dedupeKey || item.dedupeKey !== incoming.dedupeKey);
  return [incoming, ...distinct]
    .sort((a, b) => rank[b.severity] - rank[a.severity])
    .slice(0, 3);
}
