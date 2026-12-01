export const PROTECTED_DASHBOARD_PREFIXES = [
  '/dashboard',
  '/cameras',
  '/camera-groups',
  '/live',
  '/zones',
  '/calibration',
  '/alerts',
  '/alert-rules',
  '/analytics',
  '/events',
  '/faces',
  '/recordings',
  '/safety',
  '/traffic',
  '/reid',
  '/forecast',
  '/escalation',
  '/webhooks',
  '/users',
  '/settings',
  '/training',
  '/people-operations',
] as const;

export const AUTH_ROUTES = [
  '/login',
  '/register',
  '/forgot-password',
  '/reset-password',
] as const;

export function matchesRoutePrefix(pathname: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export function isProtectedDashboardPath(pathname: string): boolean {
  return matchesRoutePrefix(pathname, PROTECTED_DASHBOARD_PREFIXES);
}

export function isAuthRoute(pathname: string): boolean {
  return matchesRoutePrefix(pathname, AUTH_ROUTES);
}

function decodeBase64Url(segment: string): string | null {
  if (!segment) return null;
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  try {
    if (typeof atob === 'function') {
      const binary = atob(padded);
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(padded, 'base64').toString('utf8');
    }
    return null;
  } catch {
    return null;
  }
}

export function decodeJwtPayload(token: string | null | undefined): Record<string, unknown> | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const json = decodeBase64Url(parts[1]);
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function isJwtExpiredOrMalformed(
  token: string | null | undefined,
  nowSec: number = Math.floor(Date.now() / 1000),
): boolean {
  const payload = decodeJwtPayload(token);
  if (!payload) return true;
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return true;
  return payload.exp <= nowSec;
}

export function sanitizeNextPath(next: string | null | undefined, fallback = '/dashboard'): string {
  if (!next || typeof next !== 'string') return fallback;
  const trimmed = next.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return fallback;
  }
  if (/[\r\n\0]/.test(trimmed)) return fallback;
  try {
    const parsed = new URL(trimmed, 'http://localhost');
    if (parsed.origin !== 'http://localhost') return fallback;
    if (parsed.pathname.startsWith('//')) return fallback;
    if (isAuthRoute(parsed.pathname)) return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

export function syncAuthCookie(token: string | null | undefined): void {
  if (typeof document === 'undefined') return;
  const secure = typeof window !== 'undefined' && window.location.protocol === 'https:' ? '; Secure' : '';
  if (token) {
    document.cookie = `auth-token=${encodeURIComponent(token)}; path=/; max-age=${7 * 24 * 60 * 60}; SameSite=Lax${secure}`;
  } else {
    document.cookie = `auth-token=; path=/; max-age=0; SameSite=Lax${secure}`;
  }
}
