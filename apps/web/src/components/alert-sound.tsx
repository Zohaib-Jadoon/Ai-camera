'use client';

import { useSyncExternalStore } from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import {
  ALERT_MUTE_CHANGE_EVENT,
  ALERT_MUTE_STORAGE_KEY,
  isAlertSoundMuted,
  setAlertSoundMuted,
} from '@/lib/alert-audio';

function subscribeMuteState(onStoreChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === ALERT_MUTE_STORAGE_KEY) {
      onStoreChange();
    }
  };
  window.addEventListener(ALERT_MUTE_CHANGE_EVENT, onStoreChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(ALERT_MUTE_CHANGE_EVENT, onStoreChange);
    window.removeEventListener('storage', onStorage);
  };
}

export function AlertSoundToggle() {
  const muted = useSyncExternalStore(subscribeMuteState, isAlertSoundMuted, () => false);

  const toggleMute = () => {
    setAlertSoundMuted(!muted);
  };

  return (
    <button
      onClick={toggleMute}
      className="p-2 rounded-lg hover:bg-slate-800/60 text-slate-400 hover:text-slate-200 transition-colors"
      title={muted ? 'Unmute alert sounds' : 'Mute alert sounds'}
      aria-label={muted ? 'Unmute alert sounds' : 'Mute alert sounds'}
    >
      {muted ? <VolumeX className="w-4 h-4 text-slate-500" /> : <Volume2 className="w-4 h-4 text-blue-400" />}
    </button>
  );
}

export default function AlertSound() {
  return null;
}
