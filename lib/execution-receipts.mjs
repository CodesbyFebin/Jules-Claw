import { createHash, createPublicKey, createPrivateKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Ed25519 signed execution receipts. A receipt binds one approved execution
// to its approval, action digest, commit, artifact digest, outcome and the
// audit-journal head at the time it was issued. Receipts are chained, so
// removing, reordering or replaying one breaks the chain.

export const RECEIPT_VERSION = 1;

// Canonical JSON: object keys sorted recursively, arrays in order, no whitespace.
export function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalize(value[key])).join(',') + '}';
}

export function payloadDigest(receipt) {
  const { signature, ...payload } = receipt;
  return createHash('sha256').update(canonicalize(payload)).digest('hex');
}

export function generateSigningKey(keyId = 'rc3-' + randomUUID().slice(0, 8)) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    keyId,
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

export function signReceipt(payload, { keyId, privateKey }) {
  if (typeof keyId !== 'string' || !keyId) throw new Error('Receipt signing key ID required');
  if (typeof privateKey !== 'string' || !privateKey.includes('PRIVATE KEY')) throw new Error('Receipt signing private key required');
  const unsigned = { ...payload, version: RECEIPT_VERSION };
  const value = sign(null, Buffer.from(canonicalize(unsigned)), createPrivateKey(privateKey)).toString('base64');
  return { ...unsigned, signature: { alg: 'ed25519', keyId, value } };
}

export function verifyReceipt(receipt, keyring) {
  if (!receipt || typeof receipt !== 'object') return { valid: false, reason: 'missing_receipt' };
  const signature = receipt.signature;
  if (!signature || signature.alg !== 'ed25519' || typeof signature.value !== 'string') return { valid: false, reason: 'missing_signature' };
  const publicKey = keyring?.[signature.keyId];
  if (!publicKey) return { valid: false, reason: 'unknown_key' };
  const { signature: _omit, ...unsigned } = receipt;
  let ok = false;
  try { ok = verify(null, Buffer.from(canonicalize(unsigned)), createPublicKey(publicKey), Buffer.from(signature.value, 'base64')); }
  catch { ok = false; }
  if (!ok) return { valid: false, reason: 'bad_signature' };
  if (unsigned.version !== RECEIPT_VERSION) return { valid: false, reason: 'unsupported_version' };
  for (const field of ['receiptId', 'approvalId', 'actionDigest', 'capability', 'taskId', 'sourceSha256', 'outcome']) {
    if (typeof unsigned[field] !== 'string' || !unsigned[field]) return { valid: false, reason: 'missing_' + field };
  }
  if (!['passed', 'failed'].includes(unsigned.outcome)) return { valid: false, reason: 'invalid_outcome' };
  return { valid: true, keyId: signature.keyId, receiptId: unsigned.receiptId };
}

// --- receipt store (SQLite, same file as the approval journal) ---

export function ensureReceiptStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS execution_receipts (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    receipt_id TEXT NOT NULL UNIQUE,
    approval_id TEXT NOT NULL UNIQUE,
    payload_json TEXT NOT NULL,
    digest TEXT NOT NULL,
    key_id TEXT NOT NULL,
    issued_at INTEGER NOT NULL,
    prior_chain_hash TEXT NOT NULL,
    chain_hash TEXT NOT NULL
  );`);
}

function chainHash(prior, digest) {
  return createHash('sha256').update(prior + '\n' + digest).digest('hex');
}

export function receiptChainHead(db) {
  ensureReceiptStore(db);
  const row = db.prepare('SELECT chain_hash FROM execution_receipts ORDER BY seq DESC LIMIT 1').get();
  return row ? row.chain_hash : null;
}

// Appends a signed receipt. Rejects a replayed receipt ID, a second receipt
// for the same approval, an unsigned receipt, and any break in the chain.
export function appendReceipt(db, receipt) {
  ensureReceiptStore(db);
  const signature = receipt?.signature;
  if (!signature || signature.alg !== 'ed25519' || !signature.keyId || !signature.value) throw new Error('Signed receipt required');
  const digest = payloadDigest(receipt);
  const prior = receiptChainHead(db);
  if (receipt.previous !== (prior ?? null)) throw new Error('Receipt chain link mismatch');
  db.exec('BEGIN IMMEDIATE');
  try {
    const replay = db.prepare('SELECT 1 FROM execution_receipts WHERE receipt_id=? OR approval_id=?').get(receipt.receiptId, receipt.approvalId);
    if (replay) throw new Error('Receipt replay rejected');
    const chain = chainHash(prior ?? '0'.repeat(64), digest);
    db.prepare(`INSERT INTO execution_receipts(receipt_id, approval_id, payload_json, digest, key_id, issued_at, prior_chain_hash, chain_hash)
      VALUES (?,?,?,?,?,?,?,?)`)
      .run(receipt.receiptId, receipt.approvalId, JSON.stringify(receipt), digest, signature.keyId, receipt.issuedAt, prior ?? '0'.repeat(64), chain);
    db.exec('COMMIT');
    return chain;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

// Verifies every stored receipt: signature against the keyring (which may hold
// rotated keys), digest, chain link and approval binding.
export function verifyReceiptChain(db, keyring) {
  ensureReceiptStore(db);
  const rows = db.prepare('SELECT * FROM execution_receipts ORDER BY seq ASC').all();
  let prior = '0'.repeat(64);
  for (const row of rows) {
    let receipt;
    try { receipt = JSON.parse(row.payload_json); } catch { return { valid: false, count: rows.length, reason: 'corrupt_payload', receiptId: row.receipt_id }; }
    const verified = verifyReceipt(receipt, keyring);
    if (!verified.valid) return { valid: false, count: rows.length, reason: verified.reason, receiptId: row.receipt_id };
    if (payloadDigest(receipt) !== row.digest) return { valid: false, count: rows.length, reason: 'digest_mismatch', receiptId: row.receipt_id };
    if (row.prior_chain_hash !== prior) return { valid: false, count: rows.length, reason: 'chain_link_mismatch', receiptId: row.receipt_id };
    if (chainHash(prior, row.digest) !== row.chain_hash) return { valid: false, count: rows.length, reason: 'chain_hash_mismatch', receiptId: row.receipt_id };
    if (receipt.previous !== (row.prior_chain_hash === '0'.repeat(64) ? null : row.prior_chain_hash)) {
      return { valid: false, count: rows.length, reason: 'receipt_link_mismatch', receiptId: row.receipt_id };
    }
    prior = row.chain_hash;
  }
  return { valid: true, count: rows.length, head: rows.length ? prior : null };
}

export function keyringFromEnv(env = process.env) {
  if (!env.JULES_RECEIPT_KEYS) return null;
  try {
    const parsed = JSON.parse(env.JULES_RECEIPT_KEYS);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

export function signerFromEnv(env = process.env) {
  let privateKey = env.JULES_RECEIPT_SIGNING_KEY || null;
  if (!privateKey && env.JULES_RECEIPT_SIGNING_KEY_FILE) {
    try { privateKey = readFileSync(env.JULES_RECEIPT_SIGNING_KEY_FILE, 'utf8'); } catch { return null; }
  }
  if (!privateKey) return null;
  return { keyId: env.JULES_RECEIPT_KEY_ID || 'default', privateKey };
}

// Builds, signs and stores the receipt for one approved execution.
export function issueReceipt(db, {
  approvalId, actionDigest, capability, taskId, sourceSha256, commitSha = null,
  outcome, exitCode = null, timedOut = false, truncated = false, journalHead, signer, now = Date.now(),
}) {
  const previous = receiptChainHead(db);
  const payload = {
    receiptId: randomUUID(),
    issuedAt: now,
    approvalId,
    actionDigest,
    capability,
    taskId,
    sourceSha256,
    commitSha,
    artifact: { path: 'target.mjs', sha256: sourceSha256 },
    outcome,
    exitCode,
    timedOut: Boolean(timedOut),
    truncated: Boolean(truncated),
    journalHead,
    previous,
  };
  const receipt = signReceipt(payload, signer);
  appendReceipt(db, receipt);
  return receipt;
}
