'use client';

import { useEffect, useRef, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAuthStore, type AuthUser } from '@/store/auth-store';
import { api } from '@/lib/api';
import { Shield } from 'lucide-react';

interface OAuthExchangeResponse {
  access_token: string;
  refresh_token?: string;
  user: AuthUser;
}

/**
 * /auth/callback
 *
 * Receives a short-lived single-use opaque code (?code=...) from Google OAuth
 * and exchanges it server-side via POST /api/auth/oauth/exchange so tokens
 * never appear in URL history or Referer headers.
 */
function OAuthCallbackHandler() {
  const router = useRouter();
  const params = useSearchParams();
  const setAuth = useAuthStore((s) => s.setAuth);
  const exchangedRef = useRef(false);

  useEffect(() => {
    if (exchangedRef.current) return;
    exchangedRef.current = true;

    const code = params.get('code');
    if (!code) {
      router.replace('/login?reason=oauth_failed');
      return;
    }

    let cancelled = false;
    api
      .post<OAuthExchangeResponse>('/auth/oauth/exchange', { code })
      .then(({ data }) => {
        if (cancelled) return;
        setAuth(data.user, data.access_token, data.refresh_token);
        router.replace('/dashboard');
      })
      .catch(() => {
        if (!cancelled) {
          router.replace('/login?reason=oauth_failed');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [params, router, setAuth]);

  return (
    <div className="min-h-screen bg-[#020817] flex flex-col items-center justify-center gap-4">
      <div className="w-14 h-14 bg-blue-600/20 border border-blue-500/30 rounded-2xl flex items-center justify-center">
        <Shield className="w-7 h-7 text-blue-400" />
      </div>
      <p className="text-slate-400 text-sm animate-pulse">Completing sign-in…</p>
    </div>
  );
}

export default function OAuthCallbackPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-[#020817] flex items-center justify-center">
          <p className="text-slate-500 text-sm">Loading…</p>
        </div>
      }
    >
      <OAuthCallbackHandler />
    </Suspense>
  );
}
