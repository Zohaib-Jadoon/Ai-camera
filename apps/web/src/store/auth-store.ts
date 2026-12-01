'use client';

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { syncAuthCookie } from '../lib/route-auth';

export type UserRole = 'ADMIN' | 'SECURITY_OPERATOR' | 'VIEWER';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  avatar_url?: string;
}

interface AuthState {
  user: AuthUser | null;
  token: string | null;
  refreshToken: string | null;
  setAuth: (user: AuthUser, token: string, refreshToken?: string) => void;
  logout: () => void;
  // Role helpers
  isAdmin: () => boolean;
  isOperator: () => boolean;
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      token: null,
      refreshToken: null,

      setAuth: (user, token, refreshToken) => {
        set({ user, token, refreshToken: refreshToken ?? null });
        syncAuthCookie(token);
      },

      logout: () => {
        set({ user: null, token: null, refreshToken: null });
        syncAuthCookie(null);
      },

      isAdmin: () => get().user?.role === 'ADMIN',
      isOperator: () =>
        get().user?.role === 'ADMIN' || get().user?.role === 'SECURITY_OPERATOR',
    }),
    {
      name: 'auth-storage',
      onRehydrateStorage: () => (state) => {
        syncAuthCookie(state?.token ?? null);
      },
    },
  ),
);
