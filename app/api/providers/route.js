import { getPool } from '../../../lib/desk';
import { withTenantTransaction } from '../../../lib/tenant-db.mjs';
import { requestIdentity, assertPermission } from '../../../lib/request-identity.mjs';
import { authorizeProvider, revokeProvider, listProviderAuthorizations, PROVIDERS, validateProvider } from '../../../lib/provider-authorization.mjs';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function fail(e) {
  if ([400, 401, 403, 409].includes(e.status)) return Response.json({ error: e.message }, { status: e.status });
  return Response.json({ error: e.status === 503 ? e.message : 'Provider authorization storage unavailable' }, { status: e.status || 503 });
}

export async function GET(request) {
  try {
    const identity = assertPermission(await requestIdentity(request), 'read');
    const authorizations = await withTenantTransaction(getPool(), identity.tenantId, client => listProviderAuthorizations(client, identity.tenantId));
    return Response.json({ providers: PROVIDERS, authorizations }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) { return fail(e); }
}

export async function POST(request) {
  try {
    const identity = assertPermission(await requestIdentity(request), 'administer');
    const body = await request.json();
    let provider;
    try { provider = validateProvider(body?.provider); } catch { return Response.json({ error: 'Unknown provider' }, { status: 400 }); }
    const authorization = await withTenantTransaction(getPool(), identity.tenantId, client =>
      authorizeProvider(client, identity.tenantId, provider, identity.userId || 'local-operator'));
    return Response.json({ authorization }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
  } catch (e) { return fail(e); }
}

export async function DELETE(request) {
  try {
    const identity = assertPermission(await requestIdentity(request), 'administer');
    const provider = new URL(request.url).searchParams.get('provider');
    if (!PROVIDERS.includes(provider)) return Response.json({ error: 'Unknown provider' }, { status: 400 });
    const revoked = await withTenantTransaction(getPool(), identity.tenantId, client =>
      revokeProvider(client, identity.tenantId, provider));
    return Response.json({ revoked }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) { return fail(e); }
}
