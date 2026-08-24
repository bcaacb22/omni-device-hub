// Completes the visible Super Proxy username/password fields using an encrypted
// inventory secret. The plaintext exists only in this process and the Android
// input event; it is never printed or returned.

import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { openSecret } from '/opt/omni-device-hub/hub/storage/secrets.mjs';

const databasePath = process.env.OMNI_INVENTORY_DB || '/var/lib/omni-hub/omni-inventory.db';
const keyPath = process.env.OMNI_SECRET_KEY_PATH || '/var/lib/omni-hub/inventory-secret.key';
const serial = process.env.OMNI_ADB_SERIAL || '127.0.0.1:5558';
const proxyId = Number(process.env.OMNI_PROXY_ID || 17);

function fail(reason) {
  console.error(`FAILED=${reason}`);
  process.exit(1);
}

function adb(...args) {
  const result = spawnSync('adb', ['-s', serial, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  });
  if (result.status !== 0) fail('adb_input_failed');
}

const db = new DatabaseSync(databasePath, { readOnly: true });
const proxy = db.prepare(
  'SELECT id, username, secret_cipher, has_secret FROM proxies WHERE id = ?'
).get(proxyId);
db.close();

if (!proxy || !proxy.has_secret || !proxy.secret_cipher) fail('proxy_secret_missing');
if (!/^[A-Za-z0-9._@-]+$/.test(String(proxy.username || ''))) fail('unsupported_username_characters');

let password = openSecret(proxy.secret_cipher, { keyPath });
if (!password) fail('proxy_secret_empty');
if (!/^[A-Za-z0-9._@!#$%+,-]+$/.test(password)) fail('unsupported_password_characters');

// Coordinates are for Super Proxy 3.2.2 (versionCode 927) at 720x1280, on the
// scrolled add-profile form with Username and Password visible.
adb('shell', 'input', 'tap', '250', '576');
adb('shell', 'input', 'text', String(proxy.username));
adb('shell', 'input', 'tap', '250', '710');
adb('shell', 'input', 'text', password.replaceAll('%', '\\%'));
password = null;
adb('shell', 'input', 'keyevent', '4');
adb('shell', 'input', 'tap', '672', '104');

console.log(`PROXY_ID=${proxyId}`);
console.log('SECRET_LOGGED=false');
console.log('AUTH_INPUT_RESULT=ok');
