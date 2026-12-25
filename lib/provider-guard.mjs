import { requestIdentity, assertPermission } from './request-identity.mjs';
import { withTenantTransaction } from './tenant-db.mjs';
import { getPool } from './desk.js';
import { providerAuthorized, validateProvider } from './provider-authorization.mjs';

// Provider routes call this before touching an external API. In single-operator
// mode the local owner keeps the existing behaviour. With session identity a
// tenant needs an explicit, per-provider grant: identity alone never authorises
// the shared provider credentials.
export async function requireProviderAccess(request, provider, action = 'read', options = {}) {
  validateProvider(provider);
  const identity = assertPermission(await requestIdentity(request, options), action);
  if (identity.mode !== 'verified-session') return identity;
  const pool = options.pool || getPool();
  const granted = await withTenantTransaction(pool, identity.tenantId, client => providerAuthorized(client, identity.tenantId, provider));
  if (!granted) throw Object.assign(new Error(`Provider '${provider}' is not authorized for this tenant`), { status: 403 });
  return identity;
}

export function providerFailure(error) {
  return Response.json({ error: error.status === 403 || error.status === 401 ? error.message : (error.status === 503 ? error.message : 'Provider unavailable') }, { status: error.status || 503 });
}
