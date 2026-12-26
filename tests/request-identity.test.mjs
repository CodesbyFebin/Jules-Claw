import test from 'node:test';
import assert from 'node:assert/strict';
import { requestIdentity, assertPermission } from '../lib/request-identity.mjs';
import { LOCAL_TENANT } from '../lib/tenant-db.mjs';

const envNames = ['JULES_AUTH_ENABLED', 'JULES_DEPLOYMENT_MODE', 'BETTER_AUTH_SECRET', 'DATABASE_URL', 'BETTER_AUTH_URL'];
const OTHER_TENANT = '00000000-0000-4000-8000-000000000002';
function withIdentityMode(fn) {
  const prior = Object.fromEntries(envNames.map(k => [k, process.env[k]]));
  Object.assign(process.env, {
    JULES_AUTH_ENABLED: 'true', JULES_DEPLOYMENT_MODE: 'local-single-operator',
    BETTER_AUTH_SECRET: 'a'.repeat(48), DATABASE_URL: 'postgresql://localhost/test',
    BETTER_AUTH_URL: 'http://127.0.0.1:3000',
  });
  return Promise.resolve().then(fn).finally(() => {
    for (const k of envNames) if (prior[k] === undefined) delete process.env[k]; else process.env[k] = prior[k];
  });
}
const session = { api: { getSession: async () => ({ user: { id: 'trusted' } }) } };

test('verified session and database membership determine identity, not forged headers', () => withIdentityMode(async () => {
  const headers = new Headers({ 'x-user-id': 'attacker' });
  const identity = await requestIdentity({ headers }, {
    getAuth: async () => session,
    membershipLookup: async id => { assert.equal(id, 'trusted'); return { tenantId: LOCAL_TENANT, role: 'viewer' }; },
  });
  assert.equal(identity.tenantId, LOCAL_TENANT);
  assertPermission(identity, 'read');
  assert.throws(() => assertPermission(identity, 'write'), /Forbidden/);
}));

test('missing session or membership fails closed', () => withIdentityMode(async () => {
  const request = { headers: new Headers() };
  await assert.rejects(requestIdentity(request, { getAuth: async () => ({ api: { getSession: async () => null } }) }), e => e.status === 401);
  await assert.rejects(requestIdentity(request, { getAuth: async () => session, membershipLookup: async () => null }), e => e.status === 403);
  await assert.rejects(requestIdentity(request, { getAuth: async () => session, membershipLookup: async () => [] }), e => e.status === 403);
}));

test('multiple memberships require an explicit selection among them', () => withIdentityMode(async () => {
  const memberships = [{ tenantId: LOCAL_TENANT, role: 'viewer' }, { tenantId: OTHER_TENANT, role: 'admin' }];
  const options = { getAuth: async () => session, membershipLookup: async () => memberships };
  await assert.rejects(requestIdentity({ headers: new Headers() }, options), e => e.status === 409 && /select a tenant/.test(e.message));
  const selected = await requestIdentity({ headers: new Headers({ 'x-tenant-id': OTHER_TENANT }) }, options);
  assert.equal(selected.tenantId, OTHER_TENANT);
  assert.equal(selected.role, 'admin');
  const first = await requestIdentity({ headers: new Headers({ 'x-tenant-id': LOCAL_TENANT }) }, options);
  assert.equal(first.tenantId, LOCAL_TENANT);
  // A selection outside the verified memberships is refused, never honoured.
  await assert.rejects(
    requestIdentity({ headers: new Headers({ 'x-tenant-id': '00000000-0000-4000-8000-000000000099' }) }, options),
    e => e.status === 403 && /Not a member/.test(e.message));
  await assert.rejects(
    requestIdentity({ headers: new Headers({ 'x-tenant-id': OTHER_TENANT }) }, {
      getAuth: async () => session, membershipLookup: async () => [memberships[0]],
    }),
    e => e.status === 403);
}));
