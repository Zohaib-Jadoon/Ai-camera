import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import {
  isAuthRoute,
  isJwtExpiredOrMalformed,
  isProtectedDashboardPath,
  sanitizeNextPath,
} from './lib/route-auth';

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const token = request.cookies.get('auth-token')?.value;
  const hasValidToken = Boolean(token && !isJwtExpiredOrMalformed(token));

  if (isProtectedDashboardPath(pathname) && !hasValidToken) {
    const loginUrl = new URL('/login', request.url);
    const safeNext = sanitizeNextPath(`${pathname}${search}`, '');
    if (safeNext) {
      loginUrl.searchParams.set('next', safeNext);
    }
    const response = NextResponse.redirect(loginUrl);
    if (token) {
      response.cookies.delete('auth-token');
    }
    return response;
  }

  if (isAuthRoute(pathname)) {
    if (hasValidToken) {
      return NextResponse.redirect(new URL('/dashboard', request.url));
    }
    if (token) {
      const response = NextResponse.next();
      response.cookies.delete('auth-token');
      return response;
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!api|_next/static|_next/image|favicon.ico|.*\\..*).*)'],
};
