import { createHash, createPublicKey, createPrivateKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Ed25519 signed execution receipts. A receipt binds one approved execution
// to its approval, action digest, commit, artifact digest, outcome and the
// audit-journal head at the time it was issued. Receipts are chained, so
// removing, reordering, replaying or truncating one breaks verification, and
// an external signed checkpoint detects tail truncation.

export const RECEIPT_VERSION = 1;
export const CAPABILITIES = Object.freeze(['verify.syntax', 'verify.node-tests']);
const HEX64 = /^[a-f0-9]{64}$/;
const HEX40 = /^[a-f0-9]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TASK_ID = /^[A-Za-z0-9_-]{8,96}$/;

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

export function publicKeyFromPrivate(privateKeyPem) {
  return createPublicKey(createPrivateKey(privateKeyPem)).export({ type: 'spki', format: 'pem' }).toString();
}

export function signReceipt(payload, { keyId, privateKey }) {
  if (typeof keyId !== 'string' || !keyId) throw new Error('Receipt signing key ID required');
  if (typeof privateKey !== 'string' || !privateKey.includes('PRIVATE KEY')) throw new Error('Receipt signing private key required');
  const unsigned = { ...payload, version: RECEIPT_VERSION };
  const value = sign(null, Buffer.from(canonicalize(unsigned)), createPrivateKey(privateKey)).toString('base64');
  return { ...unsigned, signature: { alg: 'ed25519', keyId, value } };
}

// --- keyring with lifecycle: active → retired → revoked ---
// An entry is either a public-key PEM string (legacy, treated as active) or
// { publicKey, status, activatedAt?, retiredAt?, revokedAt? }.

export function normalizeKeyring(keyring) {
  const normalized = {};
  for (const [keyId, entry] of Object.entries(keyring || {})) {
    if (typeof entry === 'string') normalized[keyId] = { publicKey: entry, status: 'active' };
    else if (entry && typeof entry.publicKey === 'string') normalized[keyId] = { ...entry, status: entry.status || 'active' };
  }
  return normalized;
}

export function rotateSigningKey(keyring, { keyId, publicKey, now = Date.now() }) {
  const ring = normalizeKeyring(keyring);
  if (!keyId || typeof publicKey !== 'string') throw new Error('Rotation requires a key ID and a public key');
  if (ring[keyId]) throw new Error('Key ID already exists in the keyring');
  for (const [id, entry] of Object.entries(ring)) {
    if (entry.status === 'active') ring[id] = { ...entry, status: 'retired', retiredAt: now };
  }
  ring[keyId] = { publicKey, status: 'active', activatedAt: now };
  return ring;
}

export function revokeSigningKey(keyring, keyId, now = Date.now()) {
  const ring = normalizeKeyring(keyring);
  if (!ring[keyId]) throw new Error('Unknown key ID');
  ring[keyId] = { ...ring[keyId], status: 'revoked', revokedAt: now };
  return ring;
}

export function activeSigningKeyId(keyring) {
  const active = Object.entries(normalizeKeyring(keyring)).filter(([, entry]) => entry.status === 'active');
  if (active.length !== 1) throw new Error('Keyring must have exactly one active signing key');
  return active[0][0];
}

// Structural checks: digest formats, types and artifact/journal consistency.
export function validateReceiptShape(receipt) {
  if (!receipt || typeof receipt !== 'object') return 'missing_receipt';
  if (receipt.version !== RECEIPT_VERSION) return 'unsupported_version';
  if (typeof receipt.receiptId !== 'string' || !UUID.test(receipt.receiptId)) return 'invalid_receipt_id';
  if (!Number.isSafeInteger(receipt.issuedAt) || receipt.issuedAt < 0) return 'invalid_issued_at';
  if (typeof receipt.approvalId !== 'string' || !UUID.test(receipt.approvalId)) return 'invalid_approval_id';
  if (typeof receipt.actionDigest !== 'string' || !HEX64.test(receipt.actionDigest)) return 'invalid_action_digest';
  if (!CAPABILITIES.includes(receipt.capability)) return 'invalid_capability';
  if (typeof receipt.taskId !== 'string' || !TASK_ID.test(receipt.taskId)) return 'invalid_task_id';
  if (typeof receipt.sourceSha256 !== 'string' || !HEX64.test(receipt.sourceSha256)) return 'invalid_source_sha256';
  if (receipt.commitSha !== null && (typeof receipt.commitSha !== 'string' || !HEX40.test(receipt.commitSha))) return 'invalid_commit_sha';
  if (!receipt.artifact || typeof receipt.artifact !== 'object') return 'missing_artifact';
  if (typeof receipt.artifact.path !== 'string' || !receipt.artifact.path) return 'invalid_artifact_path';
  if (receipt.artifact.sha256 !== receipt.sourceSha256) return 'artifact_digest_mismatch';
  if (!['passed', 'failed'].includes(receipt.outcome)) return 'invalid_outcome';
  if (receipt.exitCode !== null && !Number.isSafeInteger(receipt.exitCode)) return 'invalid_exit_code';
  if (typeof receipt.timedOut !== 'boolean' || typeof receipt.truncated !== 'boolean') return 'invalid_result_flags';
  if (receipt.journalHead !== null && (typeof receipt.journalHead !== 'string' || !HEX64.test(receipt.journalHead))) return 'invalid_journal_head';
  if (receipt.previous !== null && (typeof receipt.previous !== 'string' || !HEX64.test(receipt.previous))) return 'invalid_previous';
  return null;
}

export function verifyReceipt(receipt, keyring) {
  const shape = validateReceiptShape(receipt);
  if (shape) return { valid: false, reason: shape };
  const signature = receipt.signature;
  if (!signature || signature.alg !== 'ed25519' || typeof signature.value !== 'string' || typeof signature.keyId !== 'string') {
    return { valid: false, reason: 'missing_signature' };
  }
  const ring = normalizeKeyring(keyring);
  const entry = ring[signature.keyId];
  if (!entry) return { valid: false, reason: 'unknown_key' };
  if (entry.status === 'revoked') return { valid: false, reason: 'key_revoked' };
  const { signature: _omit, ...unsigned } = receipt;
  let ok = false;
  try { ok = verify(null, Buffer.from(canonicalize(unsigned)), createPublicKey(entry.publicKey), Buffer.from(signature.value, 'base64')); }
  catch { ok = false; }
  if (!ok) return { valid: false, reason: 'bad_signature' };
  return { valid: true, keyId: signature.keyId, keyStatus: entry.status, receiptId: unsigned.receiptId };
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

// Inserts one receipt inside an already-open write transaction. The chain head
// is read inside that transaction, so two concurrent appends cannot fork the
// chain; the signature is verified cryptographically before anything is stored.
export function insertReceiptInTransaction(db, receipt, keyring) {
  const verified = verifyReceipt(receipt, keyring);
  if (!verified.valid) throw new Error('Receipt rejected: ' + verified.reason);
  const digest = payloadDigest(receipt);
  const head = db.prepare('SELECT chain_hash FROM execution_receipts ORDER BY seq DESC LIMIT 1').get();
  const prior = head ? head.chain_hash : null;
  if (receipt.previous !== prior) throw new Error('Receipt chain link mismatch');
  const replay = db.prepare('SELECT 1 FROM execution_receipts WHERE receipt_id=? OR approval_id=?').get(receipt.receiptId, receipt.approvalId);
  if (replay) throw new Error('Receipt replay rejected');
  const chain = chainHash(prior ?? '0'.repeat(64), digest);
  db.prepare(`INSERT INTO execution_receipts(receipt_id, approval_id, payload_json, digest, key_id, issued_at, prior_chain_hash, chain_hash)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run(receipt.receiptId, receipt.approvalId, JSON.stringify(receipt), digest, receipt.signature.keyId, receipt.issuedAt, prior ?? '0'.repeat(64), chain);
  return chain;
}

export function appendReceipt(db, receipt, keyring) {
  ensureReceiptStore(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    const chain = insertReceiptInTransaction(db, receipt, keyring);
    db.exec('COMMIT');
    return chain;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function keyringForSigner(signer) {
  return { [signer.keyId]: { publicKey: publicKeyFromPrivate(signer.privateKey), status: 'active' } };
}

// Builds, signs and stores the receipt for one approved execution. The chain
// head is read inside the append transaction; a concurrent append that moved
// the head makes this attempt retry with the new head.
export function issueReceipt(db, {
  approvalId, actionDigest, capability, taskId, sourceSha256, commitSha = null,
  outcome, exitCode = null, timedOut = false, truncated = false, journalHead, signer, keyring, now = Date.now(),
}) {
  const ring = keyring || keyringForSigner(signer);
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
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
    try { appendReceipt(db, receipt, ring); return receipt; }
    catch (error) { lastError = error; if (!/chain link mismatch/.test(error.message)) throw error; }
  }
  throw lastError;
}

// --- independent checkpoint (detects tail truncation) ---

export function createCheckpoint(db, signer, now = Date.now()) {
  ensureReceiptStore(db);
  const count = db.prepare('SELECT count(*) AS n FROM execution_receipts').get().n;
  const head = receiptChainHead(db);
  const payload = { version: 1, count, head, issuedAt: now };
  const value = sign(null, Buffer.from(canonicalize(payload)), createPrivateKey(signer.privateKey)).toString('base64');
  return { ...payload, signature: { alg: 'ed25519', keyId: signer.keyId, value } };
}

export function verifyCheckpoint(checkpoint, keyring) {
  if (!checkpoint || typeof checkpoint !== 'object') return { valid: false, reason: 'missing_checkpoint' };
  const signature = checkpoint.signature;
  if (!signature || signature.alg !== 'ed25519' || typeof signature.value !== 'string') return { valid: false, reason: 'missing_checkpoint_signature' };
  const entry = normalizeKeyring(keyring)[signature.keyId];
  if (!entry) return { valid: false, reason: 'unknown_checkpoint_key' };
  if (entry.status === 'revoked') return { valid: false, reason: 'checkpoint_key_revoked' };
  const { signature: _omit, ...payload } = checkpoint;
  let ok = false;
  try { ok = verify(null, Buffer.from(canonicalize(payload)), createPublicKey(entry.publicKey), Buffer.from(signature.value, 'base64')); }
  catch { ok = false; }
  if (!ok) return { valid: false, reason: 'bad_checkpoint_signature' };
  if (payload.version !== 1 || !Number.isSafeInteger(payload.count) || payload.count < 0) return { valid: false, reason: 'invalid_checkpoint' };
  if (payload.head !== null && (typeof payload.head !== 'string' || !HEX64.test(payload.head))) return { valid: false, reason: 'invalid_checkpoint' };
  return { valid: true, count: payload.count, head: payload.head };
}

// Verifies every stored receipt: signature against the keyring (rotated and
// retired keys still verify, revoked keys do not), stored metadata, digest,
// chain link, receipt link, and — when supplied — an external signed
// checkpoint, which detects a truncated tail.
export function verifyReceiptChain(db, keyring, options = {}) {
  ensureReceiptStore(db);
  const rows = db.prepare('SELECT * FROM execution_receipts ORDER BY seq ASC').all();
  let prior = '0'.repeat(64);
  for (const row of rows) {
    let receipt;
    try { receipt = JSON.parse(row.payload_json); } catch { return { valid: false, count: rows.length, reason: 'corrupt_payload', receiptId: row.receipt_id }; }
    const verified = verifyReceipt(receipt, keyring);
    if (!verified.valid) return { valid: false, count: rows.length, reason: verified.reason, receiptId: row.receipt_id };
    if (payloadDigest(receipt) !== row.digest) return { valid: false, count: rows.length, reason: 'digest_mismatch', receiptId: row.receipt_id };
    if (row.key_id !== receipt.signature.keyId || row.issued_at !== receipt.issuedAt || row.receipt_id !== receipt.receiptId || row.approval_id !== receipt.approvalId) {
      return { valid: false, count: rows.length, reason: 'metadata_mismatch', receiptId: row.receipt_id };
    }
    if (row.prior_chain_hash !== prior) return { valid: false, count: rows.length, reason: 'chain_link_mismatch', receiptId: row.receipt_id };
    if (chainHash(prior, row.digest) !== row.chain_hash) return { valid: false, count: rows.length, reason: 'chain_hash_mismatch', receiptId: row.receipt_id };
    if (receipt.previous !== (row.prior_chain_hash === '0'.repeat(64) ? null : row.prior_chain_hash)) {
      return { valid: false, count: rows.length, reason: 'receipt_link_mismatch', receiptId: row.receipt_id };
    }
    prior = row.chain_hash;
  }
  const result = { valid: true, count: rows.length, head: rows.length ? prior : null };
  if (options.checkpoint) {
    const checkpoint = verifyCheckpoint(options.checkpoint, keyring);
    if (!checkpoint.valid) return { ...result, valid: false, reason: checkpoint.reason };
    if (checkpoint.count > rows.length) return { ...result, valid: false, reason: 'tail_truncated' };
    if (checkpoint.count === 0) return checkpoint.head === null ? result : { ...result, valid: false, reason: 'checkpoint_mismatch' };
    if (rows[checkpoint.count - 1].chain_hash !== checkpoint.head) return { ...result, valid: false, reason: 'checkpoint_mismatch' };
  }
  return result;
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

// Production and identity-staging deployments must not execute without a
// signed receipt; unsigned execution is refused unless explicitly allowed.
export function receiptsRequired(env = process.env) {
  if (env.JULES_REQUIRE_RECEIPTS === 'false') return false;
  return env.JULES_REQUIRE_RECEIPTS === 'true' || env.JULES_AUTH_ENABLED === 'true' || env.NODE_ENV === 'production';
}
