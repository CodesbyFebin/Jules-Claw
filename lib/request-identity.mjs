import { authConfiguration, selfHostedAuth } from './self-hosted-auth.mjs';
import { LOCAL_TENANT, validateTenantId } from './tenant-db.mjs';
import { getPool } from './desk.js';

const ROLES = ['owner', 'admin', 'operator', 'viewer'];

function normalizeMemberships(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.filter(membership => membership && typeof membership.tenantId === 'string');
}

// A browser-controlled tenant header is never an authority. It may only
// select one of the memberships the verified session already holds; an
// unverified or foreign tenant is refused.
export async function requestIdentity(request, { getAuth = selfHostedAuth, membershipLookup = lookupMemberships } = {}) {
  if (process.env.JULES_AUTH_ENABLED === 'true' && !authConfiguration().enabled) {
    throw Object.assign(new Error('Identity configuration invalid'), { status: 503 });
  }
  if (!authConfiguration().enabled) {
    return { mode: 'local-single-operator', userId: null, tenantId: LOCAL_TENANT, role: 'owner' };
  }
  const auth = await getAuth();
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user?.id) throw Object.assign(new Error('Verified session required'), { status: 401 });
  const memberships = normalizeMemberships(await membershipLookup(session.user.id));
  if (!memberships.length) throw Object.assign(new Error('No active tenant membership'), { status: 403 });

  const requested = request.headers.get('x-tenant-id');
  let membership;
  if (requested) {
    membership = memberships.find(entry => entry.tenantId === requested);
    if (!membership) throw Object.assign(new Error('Not a member of the selected tenant'), { status: 403 });
  } else if (memberships.length === 1) {
    membership = memberships[0];
  } else {
    throw Object.assign(new Error('Multiple tenant memberships: select a tenant with the x-tenant-id header'), { status: 409 });
  }
  validateTenantId(membership.tenantId);
  if (!ROLES.includes(membership.role)) throw Object.assign(new Error('Invalid tenant role'), { status: 403 });
  return { mode: 'verified-session', userId: session.user.id, tenantId: membership.tenantId, role: membership.role };
}

export async function lookupMemberships(userId) {
  const result = await getPool().query(
    `SELECT tenant_id AS "tenantId", role FROM jules_tenant_memberships
     WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at ASC LIMIT 20`,
    [userId],
  );
  return result.rows;
}

export function assertPermission(identity, action) {
  const roles = {
    read: ['owner', 'admin', 'operator', 'viewer'],
    write: ['owner', 'admin', 'operator'],
    execute: ['owner', 'admin', 'operator'],
    administer: ['owner', 'admin'],
  };
  if (!roles[action]?.includes(identity?.role)) throw Object.assign(new Error('Forbidden'), { status: 403 });
  return identity;
}
