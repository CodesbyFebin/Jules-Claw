#!/usr/bin/env node
// Writes a signed receipt-chain checkpoint to a file outside the database, so
// a truncated receipt tail can be detected later.
// Usage: node scripts/receipt-checkpoint.mjs [--db path] [--out path] [--signing-key-file path]
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { openApprovalDb } from '../lib/capability-approvals.mjs';
import { createCheckpoint, signerFromEnv } from '../lib/execution-receipts.mjs';

const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const dbPath = option('--db') || process.env.JULES_APPROVAL_DB_PATH || '.jules-state/approvals.sqlite';
const out = resolve(option('--out') || 'receipt-checkpoint.json');
const env = { ...process.env };
if (option('--signing-key-file')) env.JULES_RECEIPT_SIGNING_KEY_FILE = option('--signing-key-file');
const signer = signerFromEnv(env);
if (!signer) {
  process.stderr.write('A signing key is required: JULES_RECEIPT_SIGNING_KEY_FILE or --signing-key-file\n');
  process.exit(2);
}
const db = openApprovalDb(dbPath);
try {
  const checkpoint = createCheckpoint(db, signer);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(checkpoint, null, 2) + '\n');
  chmodSync(out, 0o644);
  process.stdout.write(JSON.stringify({ checkpoint: out, count: checkpoint.count, head: checkpoint.head }) + '\n');
} finally { db.close(); }
