#!/usr/bin/env node
// Cross-tenant HTTP qualification against a running Open Web LLM server with
// session identity enabled: two users, two tenants, forged headers and a
// tampered session cookie. Requires a disposable PostgreSQL and a built app.
// Never run against a non-disposable database.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { getMigrations } from 'better-auth/db/migration';

if (process.env.QUALIFICATION_DISPOSABLE !== 'I_CONFIRM_DISPOSABLE') {
  throw new Error('Refusing cross-tenant HTTP qualification outside a confirmed disposable environment');
}
const databaseUrl = process.env.DATABASE_URL;
const password = process.env.OPEN_JULES_PASSWORD;
const username = process.env.OPEN_JULES_USERNAME || 'admin';
const secret = process.env.BETTER_AUTH_SECRET;
const base = process.env.QUALIFY_BASE_URL || 'http://127.0.0.1:3000';
if (!databaseUrl || !password || !secret) throw new Error('DATABASE_URL, OPEN_JULES_PASSWORD and BETTER_AUTH_SECRET are required');
if (secret.length < 32) throw new Error('BETTER_AUTH_SECRET must be at least 32 characters');

const root = fileURLToPath(new URL('..', import.meta.url));
const stateDir = mkdtempSync(join(tmpdir(), 'owll-http-'));
const pool = new pg.Pool({ connectionString: databaseUrl, max: 3 });
const basic = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');

function headersFor({ cookie, body, extra = {} } = {}) {
  return {
    Authorization: basic,
    ...(cookie ? { Cookie: cookie } : {}),
    ...(body ? { 'Content-Type': 'application/json' } : {}),
    ...extra,
  };
}

function call(path, { cookie, method = 'GET', body, extra = {} } = {}) {
  return fetch(base + path, {
    method,
    headers: { ...headersFor({ cookie, body, extra }), ...(method === 'GET' ? {} : { Origin: base }) },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function migrateAuth() {
  const { runMigrations } = await getMigrations({
    database: pool,
    baseURL: base,
    secret,
    emailAndPassword: { enabled: true },
    session: { cookieCache: { enabled: false } },
  });
  await runMigrations();
}

function startServer() {
  const child = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', '3000'], {
    cwd: root,
    env: {
      ...process.env,
      JULES_AUTH_ENABLED: 'true',
      JULES_DEPLOYMENT_MODE: 'local-single-operator',
      BETTER_AUTH_URL: base,
      BETTER_AUTH_SECRET: secret,
      DATABASE_URL: databaseUrl,
      OPEN_JULES_PASSWORD: password,
      OPEN_JULES_USERNAME: username,
      JULES_MEMORY_PATH: join(stateDir, 'memory.sqlite'),
      JULES_APPROVAL_DB_PATH: join(stateDir, 'approvals.sqlite'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  return { child, log: () => log };
}

async function waitForServer(server) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(base + '/api/desk', { headers: { Authorization: basic } });
      if (res.status === 401 || res.status === 200) return;
    } catch { /* not listening yet */ }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('Server did not become ready: ' + server.log().slice(-2000));
}

async function signUp(email) {
  const res = await fetch(base + '/api/auth/sign-up/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: basic, Origin: base },
    body: JSON.stringify({ email, password: 'Correct-Horse-Battery-1', name: email.split('@')[0] }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('sign-up failed: ' + res.status + ' ' + JSON.stringify(body).slice(0, 300));
  const cookie = res.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  if (!cookie) throw new Error('sign-up returned no session cookie');
  let userId = body.user?.id;
  if (!userId) userId = (await pool.query('SELECT id FROM "user" WHERE email=$1', [email])).rows[0]?.id;
  if (!userId) throw new Error('sign-up returned no user id');
  return { cookie, userId };
}

const server = startServer();
try {
  await migrateAuth();
  await waitForServer(server);

  const tenantA = randomUUID();
  const tenantB = randomUUID();
  await pool.query('INSERT INTO jules_tenants(id) VALUES ($1),($2)', [tenantA, tenantB]);
  const alice = await signUp('alice-' + tenantA.slice(0, 8) + '@example.test');
  const bob = await signUp('bob-' + tenantB.slice(0, 8) + '@example.test');
  await pool.query('INSERT INTO jules_tenant_memberships(tenant_id,user_id,role) VALUES ($1,$2,$3),($4,$5,$6)', [
    tenantA, alice.userId, 'owner', tenantB, bob.userId, 'owner',
  ]);

  // 1. Session is required.
  assert.equal((await call('/api/desk')).status, 401, 'anonymous desk read was not refused');
  assert.equal((await call('/api/desk', { cookie: alice.cookie.replace(/=([^;]+)$/, '=tampered') })).status, 401, 'tampered session cookie was accepted');

  // 2. Tenant A writes a desk entry; tenant B cannot see, edit or address it.
  const created = await call('/api/desk', { cookie: alice.cookie, method: 'POST', body: { title: 'tenant a note', detail: 'alpha only', status: 'note' } });
  assert.equal(created.status, 201);
  const entry = (await created.json()).item;
  const listA = await (await call('/api/desk', { cookie: alice.cookie })).json();
  assert(listA.items.some(item => item.id === entry.id), 'tenant A cannot read its own entry');
  const listB = await (await call('/api/desk', { cookie: bob.cookie })).json();
  assert.equal(listB.items.some(item => item.id === entry.id), false, 'tenant B saw tenant A desk entry');

  // 3. A forged tenant header is refused; the user's own tenant may be selected.
  assert.equal((await call('/api/desk', { cookie: bob.cookie, extra: { 'x-tenant-id': tenantA } })).status, 403, 'tenant B addressed tenant A by header');
  assert.equal((await call('/api/desk', { cookie: alice.cookie, extra: { 'x-tenant-id': tenantB } })).status, 403, 'tenant A addressed tenant B by header');
  assert.equal((await call('/api/desk', { cookie: alice.cookie, extra: { 'x-tenant-id': tenantA } })).status, 200, 'own tenant selection failed');
  assert.equal((await call('/api/desk', { cookie: bob.cookie, extra: { 'x-user-id': alice.userId } })).status, 200, 'forged user header broke the request');
  const forgedUser = await (await call('/api/desk', { cookie: bob.cookie, extra: { 'x-user-id': alice.userId } })).json();
  assert.equal(forgedUser.items.some(item => item.id === entry.id), false, 'forged user header crossed tenants');

  // 4. Memory is tenant-isolated.
  const remembered = await call('/api/memory', { cookie: alice.cookie, method: 'POST', body: { key: 'shared.key', value: 'alpha-private-value', source: 'user', confidence: 0.9 } });
  assert.equal(remembered.status, 201);
  const recallB = await (await call('/api/memory?q=alpha-private-value', { cookie: bob.cookie })).json();
  assert.equal(recallB.records.length, 0, 'tenant B recalled tenant A memory');
  const recallA = await (await call('/api/memory?q=alpha-private-value', { cookie: alice.cookie })).json();
  assert.equal(recallA.records.length, 1, 'tenant A cannot recall its own memory');

  // 5. Provider grants are per tenant.
  const grantB = await call('/api/providers', { cookie: bob.cookie, method: 'POST', body: { provider: 'jules' } });
  assert.equal(grantB.status, 201);
  const providersA = await (await call('/api/providers', { cookie: alice.cookie })).json();
  assert.equal(providersA.authorizations.length, 0, 'tenant B provider grant leaked into tenant A');
  assert.equal((await call('/api/providers', { cookie: bob.cookie, extra: { 'x-tenant-id': tenantA } })).status, 403);
  const grantA = await call('/api/providers', { cookie: alice.cookie, method: 'POST', body: { provider: 'jules' } });
  assert.equal(grantA.status, 201);

  // 6. Verification jobs are tenant-scoped and start empty.
  const jobsA = await call('/api/verification', { cookie: alice.cookie });
  assert.equal(jobsA.status, 200);
  assert.equal((await jobsA.json()).jobs.length, 0);

  // 7. Durable agent runs are tenant-scoped.
  const runCreated = await call('/api/runs', { cookie: alice.cookie, method: 'POST', body: { kind: 'verify.pr', input: { pullRequestUrl: 'https://github.com/a/b/pull/1' } } });
  assert.equal(runCreated.status, 201);
  const run = (await runCreated.json()).run;
  const runsA = await (await call('/api/runs', { cookie: alice.cookie })).json();
  assert(runsA.runs.some(item => item.id === run.id), 'tenant A cannot see its own run');
  const runsB = await (await call('/api/runs', { cookie: bob.cookie })).json();
  assert.equal(runsB.runs.some(item => item.id === run.id), false, 'tenant B saw tenant A run');
  assert.equal((await call('/api/runs/' + run.id, { cookie: bob.cookie })).status, 404, 'tenant B read tenant A run');
  const runDetail = await call('/api/runs/' + run.id, { cookie: alice.cookie });
  assert.equal(runDetail.status, 200);
  assert.equal((await runDetail.json()).steps.length, 3, 'run steps were not recorded');

  // 8. Route surface that is not tenant-qualified stays closed in identity staging.
  assert.equal((await call('/api/capabilities?id=' + randomUUID(), { cookie: alice.cookie })).status, 503);

  process.stdout.write(JSON.stringify({
    gate: 'cross_tenant_http',
    status: 'PASS',
    tenants: 2,
    checks: ['session_required', 'tampered_cookie_refused', 'desk_isolation', 'forged_tenant_header_refused',
      'own_tenant_selection', 'forged_user_header_ignored', 'memory_isolation', 'provider_grant_isolation',
      'verification_scope', 'run_isolation', 'unqualified_route_closed'],
  }) + '\n');
} catch (error) {
  process.stderr.write('Cross-tenant HTTP qualification failed: ' + (error && error.message) + '\n');
  process.stderr.write('Server log:\n' + server.log().slice(-4000) + '\n');
  process.exitCode = 1;
} finally {
  server.child.kill('SIGTERM');
  await new Promise(resolve => setTimeout(resolve, 1500));
  await pool.end();
}
