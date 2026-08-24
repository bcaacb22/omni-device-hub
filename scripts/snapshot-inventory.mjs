import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';

const [sourceArg, destinationArg] = process.argv.slice(2);
if (!sourceArg || !destinationArg) {
  console.error('Usage: node scripts/snapshot-inventory.mjs <source.db> <destination.db>');
  process.exit(2);
}

const source = resolve(sourceArg);
const destination = resolve(destinationArg);
const sqlPath = destination.replaceAll("'", "''");
const database = new DatabaseSync(source, { readOnly: true });

try {
  database.exec(`VACUUM INTO '${sqlPath}'`);
} finally {
  database.close();
}

console.log('INVENTORY_SNAPSHOT=ok');
