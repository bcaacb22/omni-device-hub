// Reconfigures the visible Super Proxy profile from an encrypted Omni proxy
// record. The password exists only in this process and Android input events.

import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { openSecret } from '/opt/omni-device-hub/hub/storage/secrets.mjs';

const databasePath = process.env.OMNI_INVENTORY_DB || '/var/lib/omni-hub/omni-inventory.db';
const keyPath = process.env.OMNI_SECRET_KEY_PATH || '/var/lib/omni-hub/inventory-secret.key';
const serial = process.env.OMNI_ADB_SERIAL || '127.0.0.1:5561';
const proxyId = Number(process.env.OMNI_PROXY_ID || 0);
const reuseExistingAuth = process.env.OMNI_REUSE_EXISTING_AUTH === 'true';
const uiAlreadyReady = process.env.OMNI_UI_ALREADY_READY === 'true';

function fail(reason) { console.error(`FAILED=${reason}`); process.exit(1); }
function adb(...args) {
  const result = spawnSync('adb', ['-s', serial, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) fail(`adb_failed_${args[0] || 'unknown'}`);
  return result.stdout;
}
function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function focus() { return adb('shell', 'dumpsys', 'window').match(/mCurrentFocus[^\n]*/)?.[0] || ''; }
function waitForSuperProxy() {
  for (let elapsed = 0; elapsed < 60000; elapsed += 2000) {
    if (focus().includes('com.scheler.superproxy')) return;
    if (elapsed % 10000 === 0) adb('shell', 'am', 'start', '-n', 'com.scheler.superproxy/.activity.MainActivity');
    sleep(2000);
  }
  fail('superproxy_not_foreground');
}
function tap(x, y) { adb('shell', 'input', 'tap', String(x), String(y)); }
function clearAndType(x, y, value) {
  tap(x, y);
  adb('shell', 'input', 'keyevent', '123');
  for (let i = 0; i < 64; i += 1) adb('shell', 'input', 'keyevent', '67');
  adb('shell', 'input', 'text', String(value).replaceAll('%', '\\%').replaceAll(' ', '%s'));
}

if (!Number.isInteger(proxyId) || proxyId < 1) fail('proxy_id_required');
const db = new DatabaseSync(databasePath, { readOnly: true });
const proxy = db.prepare('SELECT id, protocol, host, port, username, secret_cipher, has_secret FROM proxies WHERE id = ?').get(proxyId);
db.close();
if (!proxy || !proxy.has_secret || !proxy.secret_cipher) fail('proxy_secret_missing');
if (String(proxy.protocol).toLowerCase() !== 'http') fail('unsupported_protocol');
if (!/^[A-Za-z0-9._@-]+$/.test(String(proxy.username || ''))) fail('unsupported_username_characters');
if (!/^[A-Za-z0-9.-]+$/.test(String(proxy.host || ''))) fail('unsupported_host');
if (!Number.isInteger(Number(proxy.port))) fail('unsupported_port');

let password = openSecret(proxy.secret_cipher, { keyPath });
if (!password) fail('proxy_secret_empty');
if (!/^[A-Za-z0-9._@!#$%+,-]+$/.test(password)) fail('unsupported_password_characters');

if (!uiAlreadyReady) {
  adb('shell', 'am', 'force-stop', 'com.scheler.superproxy');
  adb('shell', 'am', 'start', '-n', 'com.scheler.superproxy/.activity.MainActivity');
  waitForSuperProxy();
  sleep(30000); // Splash can retain focus while Flutter initializes under lockdown.
  waitForSuperProxy();
}
tap(360, 882); // stop any always-on profile that resumed while the UI loaded
sleep(3500);
tap(672, 104); // edit
sleep(2500);
clearAndType(220, 259, `Proxy ${proxy.id}`);
clearAndType(220, 531, proxy.host);
clearAndType(220, 668, proxy.port);
adb('shell', 'input', 'keyevent', '4');
if (!reuseExistingAuth) {
  adb('shell', 'input', 'swipe', '360', '690', '360', '250', '700');
  sleep(1500);
  clearAndType(250, 576, proxy.username);
  clearAndType(250, 710, password);
  adb('shell', 'input', 'keyevent', '4');
}
password = null;
tap(672, 104); // save
sleep(4000);
adb('shell', 'am', 'force-stop', 'com.scheler.superproxy');

console.log(`PROXY_ID=${proxy.id}`);
console.log(`PROXY_ENDPOINT=${proxy.host}:${proxy.port}`);
console.log(`AUTH_MODE=${reuseExistingAuth ? 'retained' : 'reentered'}`);
console.log(`UI_PRECONDITION=${uiAlreadyReady ? 'prepared' : 'self_started'}`);
console.log('SECRET_LOGGED=false');
console.log('SUPERPROXY_CONFIG_RESULT=ok');
