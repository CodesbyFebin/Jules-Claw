#!/usr/bin/env node
// Generates an Ed25519 receipt signing key. The private key is written to a
// 0600 file (never printed); the public key is printed as a keyring entry.
// Usage: node scripts/receipt-key.mjs [--key-id rc3-2026a] [--out .jules-state/receipt-key.pem]
import { writeFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { generateSigningKey } from '../lib/execution-receipts.mjs';

const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const keyId = option('--key-id') || 'rc3-' + new Date().toISOString().slice(0, 10).replaceAll('-', '');
const out = resolve(option('--out') || '.jules-state/receipt-key.pem');
if (existsSync(out)) {
  process.stderr.write(`Refusing to overwrite existing key file ${out}\n`);
  process.exit(1);
}
const key = generateSigningKey(keyId);
mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
writeFileSync(out, key.privateKey, { mode: 0o600 });
chmodSync(out, 0o600);
process.stdout.write(JSON.stringify({
  keyId,
  privateKeyFile: out,
  env: {
    JULES_RECEIPT_SIGNING_KEY_FILE: out,
    JULES_RECEIPT_KEY_ID: keyId,
    JULES_RECEIPT_KEYS: JSON.stringify({ [keyId]: { publicKey: key.publicKey, status: 'active', activatedAt: Date.now() } }),
  },
  note: 'Keep the key file private. Publish only the JULES_RECEIPT_KEYS public keyring. Rotate with rotateSigningKey (old key -> retired, still verifies), revoke with revokeSigningKey (verification fails).',
}, null, 2) + '\n');
