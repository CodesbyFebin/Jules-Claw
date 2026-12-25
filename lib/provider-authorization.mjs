// Tenant-scoped provider authorization. Default deny: a tenant may reach an
// external provider API only after an explicit grant recorded in
// tenant_provider_authorizations. The table is row-level-secured per tenant.

export const PROVIDERS = Object.freeze(['jules', 'gateway', 'github', 'nvidia', 'skills']);

export function validateProvider(provider) {
  if (typeof provider !== 'string' || !PROVIDERS.includes(provider)) throw new TypeError('Unknown provider');
  return provider;
}

// Maps a provider route to the provider whose grant it needs. Returns null for
// routes that are not provider routes (they must use their own guard).
export function providerForPath(pathname) {
  if (typeof pathname !== 'string') return null;
  if (pathname === '/api/sessions' || pathname.startsWith('/api/sessions/') || pathname === '/api/sources') return 'jules';
  if (pathname === '/api/swarm' || pathname === '/api/gateway/chat') return 'gateway';
  if (pathname.startsWith('/api/github/')) return 'github';
  if (pathname === '/api/integrations/nvidia') return 'nvidia';
  if (pathname === '/api/integrations/skills' || pathname.startsWith('/api/integrations/skills/')) return 'skills';
  return null;
}

export async function providerAuthorized(client, tenantId, provider) {
  validateProvider(provider);
  const result = await client.query(
    'SELECT 1 FROM tenant_provider_authorizations WHERE tenant_id=$1 AND provider=$2 AND revoked_at IS NULL',
    [tenantId, provider]
  );
  return result.rowCount === 1;
}

export async function authorizeProvider(client, tenantId, provider, actor) {
  validateProvider(provider);
  if (typeof actor !== 'string' || !actor) throw new TypeError('Authorizing actor required');
  const result = await client.query(
    `INSERT INTO tenant_provider_authorizations(tenant_id, provider, authorized_by)
     VALUES ($1,$2,$3)
     ON CONFLICT (tenant_id, provider) DO UPDATE
       SET authorized_by=EXCLUDED.authorized_by, authorized_at=now(), revoked_at=NULL
     RETURNING provider, authorized_by, authorized_at, revoked_at`,
    [tenantId, provider, actor]
  );
  return result.rows[0];
}

export async function revokeProvider(client, tenantId, provider) {
  validateProvider(provider);
  const result = await client.query(
    `UPDATE tenant_provider_authorizations SET revoked_at=now()
     WHERE tenant_id=$1 AND provider=$2 AND revoked_at IS NULL RETURNING provider`,
    [tenantId, provider]
  );
  return result.rowCount === 1;
}

export async function listProviderAuthorizations(client, tenantId) {
  const result = await client.query(
    `SELECT provider, authorized_by, authorized_at, revoked_at FROM tenant_provider_authorizations
     WHERE tenant_id=$1 ORDER BY provider`,
    [tenantId]
  );
  return result.rows;
}
