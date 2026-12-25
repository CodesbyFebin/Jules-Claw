import test from 'node:test';
import assert from 'node:assert/strict';
import {
  providerForPath, providerAuthorized, authorizeProvider, revokeProvider, listProviderAuthorizations, validateProvider,
} from '../lib/provider-authorization.mjs';
import { requireProviderAccess } from '../lib/provider-guard.mjs';
import { LOCAL_TENANT } from '../lib/tenant-db.mjs';

const envNames = ['JULES_AUTH_ENABLED', 'JULES_DEPLOYMENT_MODE', 'BETTER_AUTH_SECRET', 'DATABASE_URL', 'BETTER_AUTH_URL'];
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

function fakePool(rows) {
  const calls = [];
  const client = {
    query: async (sql, args) => { calls.push({ sql, args }); return { rows, rowCount: rows.length }; },
    release() {},
  };
  return { calls, connect: async () => client, query: client.query };
}

test('provider routes map to their provider, non-provider routes to null', () => {
  assert.equal(providerForPath('/api/sessions'), 'jules');
  assert.equal(providerForPath('/api/sessions/abc/message'), 'jules');
  assert.equal(providerForPath('/api/sources'), 'jules');
  assert.equal(providerForPath('/api/gateway/chat'), 'gateway');
  assert.equal(providerForPath('/api/swarm'), 'gateway');
  assert.equal(providerForPath('/api/github/evidence'), 'github');
  assert.equal(providerForPath('/api/integrations/nvidia'), 'nvidia');
  assert.equal(providerForPath('/api/integrations/skills/fetch'), 'skills');
  assert.equal(providerForPath('/api/desk'), null);
  assert.equal(providerForPath('/api/verification'), null);
  assert.throws(() => validateProvider('shell'), /Unknown provider/);
});

test('provider authorization queries are tenant-scoped', async () => {
  const granted = fakePool([{ provider: 'jules' }]);
  assert.equal(await providerAuthorized(granted, LOCAL_TENANT, 'jules'), true);
  assert.match(granted.calls[0].sql, /tenant_id=\$1 AND provider=\$2 AND revoked_at IS NULL/);
  assert.deepEqual(granted.calls[0].args, [LOCAL_TENANT, 'jules']);
  assert.equal(await providerAuthorized(fakePool([]), LOCAL_TENANT, 'jules'), false);

  const upsert = fakePool([{ provider: 'jules', authorized_by: 'user-1' }]);
  const record = await authorizeProvider(upsert, LOCAL_TENANT, 'jules', 'user-1');
  assert.equal(record.provider, 'jules');
  assert.match(upsert.calls[0].sql, /ON CONFLICT \(tenant_id, provider\)/);
  await assert.rejects(authorizeProvider(fakePool([]), LOCAL_TENANT, 'jules', ''), /actor/);

  const revoked = fakePool([{ provider: 'jules' }]);
  assert.equal(await revokeProvider(revoked, LOCAL_TENANT, 'jules'), true);
  assert.match(revoked.calls[0].sql, /SET revoked_at=now\(\)/);
  assert.equal(await revokeProvider(fakePool([]), LOCAL_TENANT, 'jules'), false);

  const listed = fakePool([]);
  await listProviderAuthorizations(listed, LOCAL_TENANT);
  assert.match(listed.calls[0].sql, /WHERE tenant_id=\$1/);
});

test('single-operator mode keeps local provider access without a grant', async () => {
  const identity = await requireProviderAccess({ headers: new Headers() }, 'jules', 'execute');
  assert.equal(identity.mode, 'local-single-operator');
  assert.equal(identity.tenantId, LOCAL_TENANT);
});

test('verified-session identity needs an explicit tenant provider grant', () => withIdentityMode(async () => {
  const session = { api: { getSession: async () => ({ user: { id: 'user-1' } }) } };
  const options = { getAuth: async () => session, membershipLookup: async () => ({ tenantId: LOCAL_TENANT, role: 'owner' }) };

  const allowed = await requireProviderAccess({ headers: new Headers() }, 'jules', 'execute', { ...options, pool: fakePool([{ provider: 'jules' }]) });
  assert.equal(allowed.tenantId, LOCAL_TENANT);
  assert.equal(allowed.userId, 'user-1');

  await assert.rejects(
    requireProviderAccess({ headers: new Headers() }, 'jules', 'execute', { ...options, pool: fakePool([]) }),
    e => e.status === 403 && /not authorized for this tenant/.test(e.message));

  // A viewer cannot spend provider credentials even when the tenant is granted.
  await assert.rejects(
    requireProviderAccess({ headers: new Headers() }, 'jules', 'execute', {
      ...options, membershipLookup: async () => ({ tenantId: LOCAL_TENANT, role: 'viewer' }), pool: fakePool([{ provider: 'jules' }]),
    }),
    e => e.status === 403);
}));
