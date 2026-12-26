import { NextResponse } from 'next/server';
import { localAccessPermitted } from './lib/access-mode.mjs';
import { providerForPath } from './lib/provider-authorization.mjs';

function equalSecrets(a, b) {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let difference = left.length ^ right.length;
  const count = Math.max(left.length, right.length);
  for (let i = 0; i < count; i++) difference |= (left[i] || 0) ^ (right[i] || 0);
  return difference === 0;
}

export function proxy(request) {
  if (!localAccessPermitted(process.env, request.nextUrl.hostname)) {
    return new NextResponse('Open Web LLM is local-only until multi-user authentication is installed', { status: 503 });
  }
  const configured = process.env.OPEN_JULES_PASSWORD;
  if (!configured || configured.length < 16) {
    return new NextResponse('Open Web LLM is locked: configure OPEN_JULES_PASSWORD (16+ characters)', { status: 503 });
  }
  const header = request.headers.get('authorization') || '';
  let valid = false;
  if (header.startsWith('Basic ')) {
    try {
      const value = atob(header.slice(6));
      const split = value.indexOf(':');
      valid = split >= 0 && equalSecrets(value.slice(0, split), process.env.OPEN_JULES_USERNAME || 'admin') && equalSecrets(value.slice(split + 1), configured);
    } catch { valid = false; }
  }
  if (!valid) {
    return new NextResponse('Authentication required', {
      status: 401,
      headers: { 'WWW-Authenticate': 'Basic realm="Open Web LLM", charset="UTF-8"', 'Cache-Control': 'no-store' },
    });
  }
  // Provider integrations and shared worker routes are not yet proven safe
  // for concurrent tenant sessions. Disable them in identity staging rather
  // than treating a signed-in user as authorized to access global resources.
  if (process.env.JULES_AUTH_ENABLED === 'true' && request.nextUrl.pathname.startsWith('/api/')) {
    const path = request.nextUrl.pathname;
    const tenantScoped = path.startsWith('/api/auth/') || path === '/api/desk' ||
      path === '/api/memory' || path === '/api/verification' || path === '/api/providers' || path === '/api/runs' ||
      /^\/api\/verification\/[0-9a-f-]{36}$/.test(path) || /^\/api\/runs\/[0-9a-f-]{36}$/.test(path);
    // Provider routes are allowed through only because each one calls
    // requireProviderAccess (tenant-scoped provider grant, default deny).
    const providerScoped = providerForPath(path) !== null;
    if (!tenantScoped && !providerScoped) return NextResponse.json({ error: 'Route is not tenant-qualified' }, { status: 503 });
  }
  if (request.nextUrl.pathname.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
    const origin = request.headers.get('origin');
    // Compare against the Host the request actually arrived on: nextUrl.origin
    // is normalised by the server and does not always match it.
    const host = request.headers.get('host');
    const expectedOrigin = host ? request.nextUrl.protocol + '//' + host : request.nextUrl.origin;
    if (origin && origin !== expectedOrigin) {
      return NextResponse.json({ error: 'Cross-origin mutations are forbidden' }, { status: 403 });
    }
  }
  const response = NextResponse.next();
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

export const config = { matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'] };
