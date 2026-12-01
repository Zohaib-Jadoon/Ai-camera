'use client';

import { useEffect } from 'react';
import { useAuthStore } from '../store/auth-store';
import { syncAuthCookie } from '../lib/route-auth';

export function SessionSync() {
  useEffect(() => {
    syncAuthCookie(useAuthStore.getState().token);

    const onStorage = (event: StorageEvent) => {
      if (event.key !== 'auth-storage') return;
      Promise.resolve(useAuthStore.persist.rehydrate())
        .then(() => {
          syncAuthCookie(useAuthStore.getState().token);
        })
        .catch(() => {
          syncAuthCookie(useAuthStore.getState().token);
        });
    };

    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  return null;
}

export default SessionSync;
