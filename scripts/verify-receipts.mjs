#!/usr/bin/env node
// Independently verifies the signed execution-receipt chain in the approval DB.
// Usage: node scripts/verify-receipts.mjs [--db path] [--keys '<json>' | --keys-file path]
//                                          [--checkpoint path]
// Exits 0 only when every receipt verifies against the keyring, the chain is
// intact and (when given) the signed checkpoint anchors the chain head.
import { readFileSync } from 'node:fs';
import { openApprovalDb } from '../lib/capability-approvals.mjs';
import { verifyReceiptChain, keyringFromEnv } from '../lib/execution-receipts.mjs';

const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const dbPath = option('--db') || process.env.JULES_APPROVAL_DB_PATH || '.jules-state/approvals.sqlite';
let keyring = keyringFromEnv();
if (option('--keys')) keyring = JSON.parse(option('--keys'));
else if (option('--keys-file')) keyring = JSON.parse(readFileSync(option('--keys-file'), 'utf8'));
if (!keyring || typeof keyring !== 'object' || !Object.keys(keyring).length) {
  process.stderr.write('A public keyring is required: JULES_RECEIPT_KEYS, --keys or --keys-file\n');
  process.exit(2);
}
const checkpoint = option('--checkpoint') ? JSON.parse(readFileSync(option('--checkpoint'), 'utf8')) : undefined;
const db = openApprovalDb(dbPath);
try {
  const result = verifyReceiptChain(db, keyring, checkpoint ? { checkpoint } : {});
  process.stdout.write(JSON.stringify({ db: dbPath, checkpoint: Boolean(checkpoint), ...result }) + '\n');
  process.exitCode = result.valid ? 0 : 1;
} finally { db.close(); }
