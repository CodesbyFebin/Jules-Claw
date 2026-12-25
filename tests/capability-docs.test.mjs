import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildCapabilityInventory } from '../scripts/capability-docs.mjs';

test('capability inventory is generated from source and in sync', async () => {
  const generated = await buildCapabilityInventory();
  const committed = await readFile(new URL('../docs/CAPABILITY_INVENTORY.md', import.meta.url), 'utf8');
  assert.equal(committed, generated, 'docs/CAPABILITY_INVENTORY.md is stale; run npm run docs:capabilities');
  for (const module of ['lib/self-hosted-auth.mjs', 'lib/local-memory.mjs', 'lib/request-identity.mjs', 'lib/provider-authorization.mjs', 'worker/leases.mjs']) {
    assert.ok(generated.includes(module), module + ' missing from the capability inventory');
  }
  assert.ok(generated.includes('/api/providers'), 'providers route missing from the capability inventory');
});
