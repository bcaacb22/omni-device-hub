import { DatabaseSync } from 'node:sqlite';

const required = name => {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(`Missing ${name}.`);
  return value;
};
const normalize = value => value.trim().replace(/^@+/, '').toLowerCase();

const dbPath = process.env.OMNI_INVENTORY_DB || '/var/lib/omni-hub/omni-inventory.db';
const id = Number(required('OMNI_ACCOUNT_ID'));
const expectedUsername = required('OMNI_EXPECTED_USERNAME');
const username = required('OMNI_USERNAME').replace(/^@+/, '');
const externalId = required('OMNI_EXTERNAL_ID');
if (!Number.isInteger(id) || id < 1 || !/^[A-Za-z0-9._-]{2,100}$/.test(username)) {
  throw new Error('Invalid account id or username.');
}

const db = new DatabaseSync(dbPath);
db.exec('BEGIN IMMEDIATE');
try {
  const account = db.prepare(
    'SELECT id, platform, username, username_normalized, external_id FROM platform_accounts WHERE id = ?'
  ).get(id);
  if (!account || account.username !== expectedUsername) {
    throw new Error('Account precondition mismatch; nothing changed.');
  }
  const normalized = normalize(username);
  const conflict = db.prepare(
    'SELECT id FROM platform_accounts WHERE platform = ? AND username_normalized = ? AND id <> ?'
  ).get(account.platform, normalized, id);
  if (conflict) throw new Error(`Target username already belongs to account ${conflict.id}.`);

  const now = new Date().toISOString();
  db.prepare(`
    UPDATE platform_accounts
       SET username = ?, username_normalized = ?, external_id = ?, updated_at = ?
     WHERE id = ?
  `).run(username, normalized, externalId, now, id);
  db.prepare(`
    INSERT INTO device_events (actor, account_id, event_type, result, detail, created_at)
    VALUES ('operator', ?, 'account.identity.corrected', 'ok', ?, ?)
  `).run(id, `${account.platform}/${account.username} corrected to ${username}; source profile ${externalId}`, now);
  db.exec('COMMIT');
  console.log(`ACCOUNT_ID=${id}`);
  console.log(`USERNAME=${username}`);
  console.log(`EXTERNAL_ID=${externalId}`);
  console.log('IDENTITY_CORRECTION=ok');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
} finally {
  db.close();
}
