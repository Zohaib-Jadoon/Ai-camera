import { api } from './api';
import { expireSession, readSession } from './session';
import { disconnectSocket } from './socket';
import { useAuthStore } from '../store/auth-store';

export async function performLogout(): Promise<void> {
  const session = readSession();
  if (session?.accessToken) {
    try {
      await api.post('/auth/logout', session.refreshToken ? { refresh_token: session.refreshToken } : {});
    } catch {
      // Clear local credentials even if the network call fails or token was already revoked.
    }
    disconnectSocket();
    expireSession(session.accessToken);
    return;
  }

  disconnectSocket();
  useAuthStore.getState().logout();
}
