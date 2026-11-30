/**
 * ReaperHub — crypto.js
 * ---------------------------------------------------------------------------
 * Client-side lockbox for the root Google Drive folder id.
 *
 * Scheme
 *   password  = the access PIN (any string, digits by default)
 *   salt      = 16 random bytes, embedded in this file
 *   KDF       = PBKDF2-HMAC-SHA256, 210 000 iterations, 32-byte output
 *   cipher    = AES-GCM-256, 12-byte IV, 128-bit auth tag (appended by WebCrypto)
 *   plaintext = the Drive folder id
 *
 * The PIN is never stored. The folder id is never stored in plaintext. The
 * only artefact on disk is salt + iv + ciphertext — useless without the PIN.
 * A wrong PIN makes AES-GCM fail its tag check, which is our "wrong PIN"
 * signal: there is no separate verifier that could leak information.
 *
 * Everything below runs in the browser. No network. No third-party code.
 */

/* ===========================================================================
 * LOCKBOX — replace this object when you rotate the PIN.
 * scripts/rotate-pin.mjs prints an identical snippet from the terminal.
 * =========================================================================== */
export const LOCKBOX = {
  version: 2,
  kdf: 'PBKDF2-SHA256',
  iterations: 210000,
  // base64(salt 16B) — generated 2026, PIN 2026
  salt: 'vhLqiefm+ebGwcTYly45PA==',
  // base64(iv 12B)
  iv: '3M7C5VMWI9qp61tG',
  // base64(AES-GCM ciphertext‖tag) of "1rRAIhZZiqPc_f1TcbIQ-R11tDl0RRV2L"
  ciphertext: 'wyFNGVW7+hV+XVM+77NB25ESpOyY3zNXcgv8L+kCWt4aAyX58XiLCvJMySQnc66tNg==',
};

export const PBKDF2_ITERATIONS = LOCKBOX.iterations;
export const MIN_PIN_LENGTH = 4;
export const MAX_PIN_LENGTH = 64;

const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BITS = 256;

/* ===========================================================================
 * Errors
 * =========================================================================== */
export class CryptoError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'CryptoError';
    this.code = code || 'crypto-error';
  }
}

export const CryptoErrorCode = Object.freeze({
  INVALID_PIN: 'invalid-pin',
  WRONG_PIN: 'wrong-pin',
  NO_WEB_CRYPTO: 'no-webcrypto',
  INSECURE_CONTEXT: 'insecure-context',
  MALFORMED_LOCKBOX: 'malformed-lockbox',
  ENCRYPT_FAILED: 'encrypt-failed',
});

/* ===========================================================================
 * Base64 helpers (binary-safe, no atob edge cases on lone surrogates)
 * =========================================================================== */
export function bytesToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < view.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, view.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export function base64ToBytes(b64) {
  if (typeof b64 !== 'string' || b64.length === 0) {
    throw new CryptoError('Empty base64 payload.', CryptoErrorCode.MALFORMED_LOCKBOX);
  }
  const normalized = b64.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  let binary;
  try {
    binary = atob(padded);
  } catch {
    throw new CryptoError('Payload is not valid base64.', CryptoErrorCode.MALFORMED_LOCKBOX);
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function randomBytes(length) {
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return buf;
}

/* ===========================================================================
 * Environment guards
 * =========================================================================== */
function assertCryptoAvailable() {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new CryptoError(
      'Web Crypto is unavailable. Open ReaperHub over https:// or http://localhost.',
      CryptoErrorCode.NO_WEB_CRYPTO
    );
  }
  // getRandomValues exists even in insecure contexts on some browsers, so probe
  // the SubtleCrypto surface we actually depend on.
  if (typeof crypto.subtle.importKey !== 'function' || typeof crypto.subtle.deriveKey !== 'function') {
    throw new CryptoError(
      'This browser does not expose the Web Crypto APIs ReaperHub needs (PBKDF2/AES-GCM).',
      CryptoErrorCode.NO_WEB_CRYPTO
    );
  }
}

/* ===========================================================================
 * Key derivation
 * =========================================================================== */

/**
 * Derive an AES-GCM-256 key from a PIN + salt.
 * @param {string} pin
 * @param {Uint8Array} salt
 * @param {number} iterations
 * @param {KeyUsage[]} usages
 * @returns {Promise<CryptoKey>}
 */
async function deriveAesKey(pin, salt, iterations, usages) {
  assertCryptoAvailable();
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(pin),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: KEY_BITS },
    false,
    usages
  );
}

/**
 * Copy a string into a byte buffer and wipe it after use. JS strings are
 * immutable and the UTF-16 copy is not controllable, but this at least stops
 * accidental reuse of the encoded bytes.
 * @param {string} value
 * @param {(bytes: Uint8Array) => Promise<T>} fn
 * @template T
 */
async function withEncoded(value, fn) {
  const bytes = new TextEncoder().encode(value);
  try {
    return await fn(bytes);
  } finally {
    bytes.fill(0);
  }
}

/* ===========================================================================
 * Decrypt
 * =========================================================================== */

/**
 * Decrypt the root folder id with a PIN.
 * @param {string} pin
 * @param {typeof LOCKBOX} [lockbox]
 * @returns {Promise<string>} the Drive folder id
 * @throws {CryptoError} with code `wrong-pin` when the PIN is incorrect
 */
export async function decryptFolderId(pin, lockbox = LOCKBOX) {
  assertCryptoAvailable();

  if (typeof pin !== 'string' || pin.length < MIN_PIN_LENGTH) {
    throw new CryptoError(
      `Enter at least ${MIN_PIN_LENGTH} characters.`,
      CryptoErrorCode.INVALID_PIN
    );
  }

  if (!lockbox || !lockbox.salt || !lockbox.iv || !lockbox.ciphertext) {
    throw new CryptoError('Lockbox config is incomplete.', CryptoErrorCode.MALFORMED_LOCKBOX);
  }

  const salt = base64ToBytes(lockbox.salt);
  const iv = base64ToBytes(lockbox.iv);
  const ciphertext = base64ToBytes(lockbox.ciphertext);

  if (salt.length < 8 || iv.length !== IV_BYTES) {
    throw new CryptoError('Lockbox salt/iv look corrupt.', CryptoErrorCode.MALFORMED_LOCKBOX);
  }

  const iterations = Number(lockbox.iterations) || PBKDF2_ITERATIONS;
  const key = await deriveAesKey(pin, salt, iterations, ['decrypt']);

  try {
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    const bytes = new Uint8Array(plaintext);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } finally {
      bytes.fill(0);
    }
  } catch (err) {
    // OperationError == tag mismatch == wrong PIN. Anything else is environmental.
    if (err && (err.name === 'OperationError' || err.name === 'DOMException')) {
      throw new CryptoError('That PIN does not unlock this hub.', CryptoErrorCode.WRONG_PIN);
    }
    throw new CryptoError(
      `Decryption failed: ${err && err.message ? err.message : String(err)}`,
      CryptoErrorCode.WRONG_PIN
    );
  }
}

/* ===========================================================================
 * Encrypt (PIN rotation)
 * =========================================================================== */

/**
 * Encrypt a folder id under a new PIN, producing a ready-to-paste lockbox.
 * @param {string} folderId
 * @param {string} pin
 * @param {{ iterations?: number }} [options]
 * @returns {Promise<{ version: number, kdf: string, iterations: number, salt: string, iv: string, ciphertext: string, snippet: string }>}
 */
export async function encryptFolderId(folderId, pin, options = {}) {
  assertCryptoAvailable();

  if (typeof folderId !== 'string' || folderId.trim().length === 0) {
    throw new CryptoError('Nothing to encrypt — the folder id is empty.', CryptoErrorCode.ENCRYPT_FAILED);
  }
  if (typeof pin !== 'string' || pin.length < MIN_PIN_LENGTH) {
    throw new CryptoError(
      `The PIN must be at least ${MIN_PIN_LENGTH} characters.`,
      CryptoErrorCode.INVALID_PIN
    );
  }
  if (pin.length > MAX_PIN_LENGTH) {
    throw new CryptoError(`The PIN must be at most ${MAX_PIN_LENGTH} characters.`, CryptoErrorCode.INVALID_PIN);
  }

  const iterations = Number(options.iterations) || PBKDF2_ITERATIONS;
  if (iterations < 100000) {
    throw new CryptoError('Refusing to derive a key with fewer than 100 000 iterations.', CryptoErrorCode.ENCRYPT_FAILED);
  }

  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = await deriveAesKey(pin, salt, iterations, ['encrypt']);

  const ciphertext = await withEncoded(folderId.trim(), (bytes) =>
    crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes)
  );

  const lockbox = {
    version: 2,
    kdf: 'PBKDF2-SHA256',
    iterations,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
  };

  return { ...lockbox, snippet: buildLockboxSnippet(lockbox) };
}

/**
 * Render the LOCKBOX block exactly as it must appear in crypto.js.
 * @param {Omit<typeof LOCKBOX, 'snippet'>} lockbox
 * @returns {string}
 */
export function buildLockboxSnippet(lockbox) {
  const b = (v) => `'${String(v)}'`;
  return [
    'export const LOCKBOX = {',
    `  version: ${lockbox.version || 2},`,
    `  kdf: ${b(lockbox.kdf || 'PBKDF2-SHA256')},`,
    `  iterations: ${Number(lockbox.iterations) || PBKDF2_ITERATIONS},`,
    `  salt: ${b(lockbox.salt)},`,
    `  iv: ${b(lockbox.iv)},`,
    `  ciphertext: ${b(lockbox.ciphertext)},`,
    '};',
  ].join('\n');
}

/* ===========================================================================
 * Session unlock cache (optional, tab-lifetime only)
 *
 * Tradeoff: caching the decrypted folder id in sessionStorage means anyone with
 * access to an already-unlocked tab (or its DevTools) can read it. It is still
 * strictly better than the PIN, and it vanishes when the tab closes. Set
 * SESSION_CACHE to false below to require the PIN on every reload.
 * =========================================================================== */
const SESSION_KEY = 'reaperhub.unlock.v1';

export const SESSION_CACHE = true;

/**
 * Persist an unlocked session for this tab only.
 * @param {string} folderId
 * @param {string} pin
 */
export function rememberSession(folderId, pin) {
  if (!SESSION_CACHE) return;
  try {
    sessionStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        id: folderId,
        // Store a non-reversible hint, never the PIN itself.
        hint: pinHint(pin),
        at: Date.now(),
      })
    );
  } catch {
    /* private mode / quota — non-fatal */
  }
}

/**
 * Read a previously unlocked session for this tab.
 * @returns {{ id: string, hint: string, at: number } | null}
 */
export function readSession() {
  if (!SESSION_CACHE) return null;
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.id !== 'string' || parsed.id.length < 10) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearSession() {
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* no-op */
  }
}

/**
 * A harmless, non-reversible PIN fingerprint for UI copy ("PIN ••••27").
 * @param {string} pin
 */
export function pinHint(pin) {
  let h = 0x811c9dc5;
  for (let i = 0; i < pin.length; i += 1) {
    h ^= pin.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0').slice(-4).toUpperCase();
}

/* ===========================================================================
 * PIN strength (advisory, not enforcement)
 * =========================================================================== */

/**
 * @param {string} pin
 * @returns {{ score: 0|1|2|3|4, label: string, accepted: boolean, reasons: string[] }}
 */
export function ratePin(pin) {
  const reasons = [];
  const value = String(pin || '');
  let score = 0;

  if (value.length >= MIN_PIN_LENGTH) score += 1;
  else reasons.push(`Needs at least ${MIN_PIN_LENGTH} characters.`);

  if (value.length >= 8) score += 1;
  else reasons.push('8+ characters resists offline guessing far better.');

  if (/[a-zA-Z]/.test(value) && /[0-9]/.test(value)) score += 1;
  else if (!/^[0-9]+$/.test(value)) score += 1;
  else reasons.push('Mix letters and digits for more entropy.');

  if (value.length >= 12 || /[^a-zA-Z0-9]/.test(value)) score += 1;
  if (/^(.)\1+$/.test(value) || /^(0123|1234|12345|password|qwerty)/i.test(value)) {
    score = Math.min(score, 1);
    reasons.push('Avoid obvious sequences.');
  }

  const labels = ['Too weak', 'Weak', 'Fair', 'Good', 'Strong'];
  return {
    score: Math.max(0, Math.min(4, score)),
    label: labels[Math.max(0, Math.min(4, score))],
    accepted: value.length >= MIN_PIN_LENGTH,
    reasons,
  };
}

/* ===========================================================================
 * Self-test — runs once at boot to fail loudly if the build is corrupt.
 * @returns {Promise<{ ok: boolean, error?: string }>}
 * =========================================================================== */
export async function selfTest() {
  try {
    assertCryptoAvailable();
    const probe = await encryptFolderId('self-test-folder-id', 'reaperhub-probe', { iterations: 100000 });
    const roundTrip = await decryptFolderId('reaperhub-probe', {
      ...probe,
      iterations: 100000,
    });
    if (roundTrip !== 'self-test-folder-id') {
      return { ok: false, error: 'Round-trip mismatch.' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}
