import { DatabaseSync } from 'node:sqlite';

const required = name => {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(`Missing ${name}.`);
  return value;
};

const dbPath = process.env.OMNI_INVENTORY_DB || '/var/lib/omni-hub/omni-inventory.db';
const id = Number(required('OMNI_PROXY_ID'));
const host = required('OMNI_EXPECTED_HOST');
const port = Number(required('OMNI_EXPECTED_PORT'));
const from = required('OMNI_PROTOCOL_FROM').toLowerCase();
const to = required('OMNI_PROTOCOL_TO').toLowerCase();
if (!Number.isInteger(id) || id < 1 || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('Invalid proxy id or port.');
}
if (!['http', 'https', 'socks5'].includes(from) || !['http', 'https', 'socks5'].includes(to) || from === to) {
  throw new Error('Invalid protocol transition.');
}

const db = new DatabaseSync(dbPath);
db.exec('BEGIN IMMEDIATE');
try {
  const proxy = db.prepare('SELECT id, protocol, host, port, username FROM proxies WHERE id = ?').get(id);
  if (!proxy || proxy.host !== host || Number(proxy.port) !== port || proxy.protocol !== from) {
    throw new Error('Proxy precondition mismatch; nothing changed.');
  }
  const conflict = db.prepare(
    'SELECT id FROM proxies WHERE protocol = ? AND host = ? AND port = ? AND username = ? AND id <> ?'
  ).get(to, host, port, proxy.username || '', id);
  if (conflict) throw new Error(`Target identity already belongs to proxy ${conflict.id}.`);

  const now = new Date().toISOString();
  db.prepare(`
    UPDATE proxies
       SET protocol = ?, status = 'unknown', verified_exit_ip = NULL,
           last_check_result = NULL, last_check_error = NULL, updated_at = ?
     WHERE id = ?
  `).run(to, now, id);
  db.prepare(`
    INSERT INTO device_events (actor, proxy_id, event_type, result, detail, created_at)
    VALUES ('operator', ?, 'proxy.protocol.corrected', 'ok', ?, ?)
  `).run(id, `${host}:${port} protocol corrected ${from} -> ${to} after Android egress validation`, now);
  db.exec('COMMIT');
  console.log(`PROXY_ID=${id}`);
  console.log(`PROTOCOL=${to}`);
  console.log('PROTOCOL_CORRECTION=ok');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
} finally {
  db.close();
}
