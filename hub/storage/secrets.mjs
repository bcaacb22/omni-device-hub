// Secret handling for proxy passwords and platform-account credentials.
//
// Contract enforced by this module and relied on by the API layer:
// - Plaintext secrets are accepted on import, encrypted immediately, and never
//   written to a log line, an event detail, or a GET response.
// - Reads go through openSecret() only, at the moment of use: the proxy checker
//   (tunnels) and the supervised-login path (account password / 2FA seed).
//   Nothing else may call it, and callers must discard the plaintext immediately.
// - secretRef() gives a stable non-reversible handle so the UI can tell "same secret"
//   from "secret changed" without ever seeing the value.

import { randomBytes, createCipheriv, createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const defaultKeyPath = join(here, '..', 'data', 'inventory-secret.key');
const ALGORITHM = 'aes-256-gcm';
const VERSION = 'v1';

export const REDACTED = '********';

function decodeKey(raw) {
  const text = String(raw).trim();
  const buffer = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, 'hex') : Buffer.from(text, 'base64');
  if (buffer.length !== 32) throw new Error('OMNI_SECRET_KEY must decode to exactly 32 bytes.');
  return buffer;
}

function loadOrCreateKeyFile(path) {
  if (existsSync(path)) return decodeKey(readFileSync(path, 'utf8'));
  mkdirSync(dirname(path), { recursive: true });
  const key = randomBytes(32);
  writeFileSync(path, key.toString('base64'), { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* best effort on Windows */ }
  return key;
}

let cachedKey = null;

export function secretKey({ keyPath } = {}) {
  if (cachedKey) return cachedKey;
  cachedKey = process.env.OMNI_SECRET_KEY
    ? decodeKey(process.env.OMNI_SECRET_KEY)
    : loadOrCreateKeyFile(keyPath || process.env.OMNI_SECRET_KEY_PATH || defaultKeyPath);
  return cachedKey;
}

export function resetSecretKeyCache() { cachedKey = null; }

// Non-reversible fingerprint. Safe to display and to store alongside the ciphertext.
export function secretRef(plaintext) {
  if (!plaintext) return null;
  return `sha256:${createHash('sha256').update(String(plaintext), 'utf8').digest('hex').slice(0, 16)}`;
}

export function sealSecret(plaintext, options) {
  if (plaintext === undefined || plaintext === null || plaintext === '') {
    return { cipher: null, ref: null, hasSecret: 0 };
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, secretKey(options), iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    cipher: [VERSION, iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join(':'),
    ref: secretRef(plaintext),
    hasSecret: 1
  };
}

// The single read path. Only moment-of-use callers (proxy checker, supervised login) may call this.
export function openSecret(sealed, options) {
  if (!sealed) return null;
  const [version, iv, tag, payload] = String(sealed).split(':');
  if (version !== VERSION || !iv || !tag || !payload) throw new Error('Stored secret is not readable.');
  const decipher = createDecipheriv(ALGORITHM, secretKey(options), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(payload, 'base64')), decipher.final()]).toString('utf8');
}

export function sameSecret(plaintext, storedRef) {
  const next = secretRef(plaintext);
  if (!next || !storedRef) return next === storedRef;
  const a = Buffer.from(next);
  const b = Buffer.from(storedRef);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Last line of defence for anything that gets logged or returned.
const SECRET_PATTERNS = [
  // scheme://user:pass@host
  /(\b[a-z][a-z0-9+.\-]*:\/\/[^\s:/@]+):([^\s@/]+)@/gi,
  // user:pass@host with no scheme, which is how most proxy errors quote credentials
  /(\b[^\s:@/]+):([^\s:@/]+)@(?=[a-z0-9]([a-z0-9.\-]*[a-z0-9])?)/gi,
  // host:port:user:pass shorthand
  /(\b\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}:[^\s:]+):([^\s:]+)/g,
  // explicit key/value forms, including 2FA seeds
  /("?(?:password|pass|secret|pwd|seed|totp|otp|2fa)"?\s*[:=]\s*)("?)([^\s,"'}]+)\2/gi
];

export function redact(value) {
  if (value === null || value === undefined) return value;
  let text = typeof value === 'string' ? value : String(value);
  text = text.replace(SECRET_PATTERNS[0], `$1:${REDACTED}@`);
  text = text.replace(SECRET_PATTERNS[1], `$1:${REDACTED}@`);
  text = text.replace(SECRET_PATTERNS[2], `$1:${REDACTED}`);
  text = text.replace(SECRET_PATTERNS[3], `$1$2${REDACTED}$2`);
  return text;
}
