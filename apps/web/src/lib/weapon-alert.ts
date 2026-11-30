export function isWeaponType(value: string): boolean {
  return /^(?:DETECTION_)?(?:WEAPON|GUN|HANDGUN|PISTOL|RIFLE|FIREARM|KNIFE|SWORD|BLADE|DAGGER|MACHETE)(?:_DETECTED)?$/.test(value.toUpperCase());
}

export function corroboratedWeapon(payload: { weapon_verified?: boolean; verification?: { method?: string; frames?: number; duration_ms?: number } }): boolean {
  return payload.weapon_verified === true && payload.verification?.method === 'temporal_roi_v1' &&
    Number.isInteger(payload.verification.frames) && (payload.verification.frames ?? 0) >= 3 &&
    Number.isFinite(payload.verification.duration_ms) && (payload.verification.duration_ms ?? 0) >= 250;
}
