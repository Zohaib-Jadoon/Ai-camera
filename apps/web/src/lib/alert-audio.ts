export type AlertSoundSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

export const ALERT_MUTE_STORAGE_KEY = 'madad_alert_sound_muted';
export const ALERT_MUTE_CHANGE_EVENT = 'madad:alert-mute-changed';

let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const ctor =
    window.AudioContext ||
    (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!ctor) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new ctor();
  }
  if (sharedAudioCtx.state === 'suspended') {
    void sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

export function isAlertSoundMuted(): boolean {
  if (typeof window === 'undefined') return false;
  return localStorage.getItem(ALERT_MUTE_STORAGE_KEY) === 'true';
}

export function setAlertSoundMuted(muted: boolean): void {
  if (typeof window === 'undefined') return;
  localStorage.setItem(ALERT_MUTE_STORAGE_KEY, String(muted));
  window.dispatchEvent(new CustomEvent(ALERT_MUTE_CHANGE_EVENT, { detail: muted }));
}

export function playAlertChime(severity: AlertSoundSeverity): void {
  if (isAlertSoundMuted()) return;
  try {
    const ctx = getAudioContext();
    if (!ctx) return;

    if (severity === 'CRITICAL') {
      const osc1 = ctx.createOscillator();
      const osc2 = ctx.createOscillator();
      const gain = ctx.createGain();
      osc1.type = 'sawtooth';
      osc2.type = 'sine';
      osc1.frequency.setValueAtTime(880, ctx.currentTime);
      osc2.frequency.setValueAtTime(1174, ctx.currentTime + 0.1);
      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
      osc1.connect(gain);
      osc2.connect(gain);
      gain.connect(ctx.destination);
      osc1.start(ctx.currentTime);
      osc2.start(ctx.currentTime + 0.1);
      osc1.stop(ctx.currentTime + 0.2);
      osc2.stop(ctx.currentTime + 0.5);
      return;
    }

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    if (severity === 'HIGH') {
      osc.frequency.setValueAtTime(587, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.15);
      gain.gain.setValueAtTime(0.1, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.35);
      return;
    }

    osc.frequency.setValueAtTime(523, ctx.currentTime);
    gain.gain.setValueAtTime(0.05, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.2);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.2);
  } catch {
    // Ignore browser autoplay restrictions gracefully.
  }
}
