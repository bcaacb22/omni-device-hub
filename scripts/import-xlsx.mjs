// Reads an .xlsx workbook and feeds a sheet to the Device Hub importer.
//
// Usage:
//   node scripts/import-xlsx.mjs "<file.xlsx>" [options]
//
// Options:
//   --list                 list the sheets and their sizes, then stop
//   --peek                 show the header and a few rows with credentials masked, then stop
//   --sheet=<name|number>  which sheet to read (default: the first)
//   --kind=proxies|accounts   which importer to call (default: proxies)
//   --commit               actually save. Without this it is preview only.
//   --protocol=http        default protocol for proxy rows
//   --platform=instagram   default platform for account rows
//   --account-column=Username2  use a workbook column as the account username
//   --header-row=<n>       force the header row instead of auto-detecting it
//   --hub=<url>            Device Hub base URL (default http://127.0.0.1:3036)
//
// Credential handling: the sheet is converted to CSV text in memory and posted
// straight to the hub. No plaintext copy is written to disk, and this script never
// prints a cell value from a password column.

import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

// ---------------------------------------------------------------- zip reading

function readZip(buffer) {
  // Locate the end-of-central-directory record by scanning backwards for its signature.
  let eocd = -1;
  for (let index = buffer.length - 22; index >= 0 && index > buffer.length - 66000; index--) {
    if (buffer.readUInt32LE(index) === 0x06054b50) { eocd = index; break; }
  }
  if (eocd === -1) throw new Error('That file is not a readable .xlsx (no zip directory found).');

  const count = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  if (cursor === 0xffffffff) throw new Error('Zip64 workbooks are not supported by this reader.');

  const entries = new Map();
  for (let item = 0; item < count; item++) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);

    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Entry ${name} has a broken local header.`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const raw = buffer.subarray(start, start + compressedSize);

    if (method === 0) entries.set(name, raw);
    else if (method === 8) entries.set(name, inflateRawSync(raw));
    else throw new Error(`Entry ${name} uses unsupported zip compression ${method}.`);

    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

// ---------------------------------------------------------------- xlsx parsing

const unescapeXml = text => String(text)
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
  .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
  .replace(/&amp;/g, '&');

function parseSharedStrings(xml) {
  if (!xml) return [];
  const strings = [];
  const items = xml.toString('utf8').match(/<si\b[\s\S]*?<\/si>|<si\b[^>]*\/>/g) || [];
  for (const item of items) {
    const pieces = [...item.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(match => unescapeXml(match[1]));
    strings.push(pieces.join(''));
  }
  return strings;
}

const columnIndex = reference => {
  const letters = reference.match(/^([A-Z]+)/)?.[1] || 'A';
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
};

function parseSheet(xml, sharedStrings) {
  const text = xml.toString('utf8');
  const rows = [];
  const rowMatches = text.match(/<row\b[^>]*>[\s\S]*?<\/row>|<row\b[^>]*\/>/g) || [];

  for (const rowXml of rowMatches) {
    const cells = [];
    const cellMatches = [...rowXml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)];
    for (const [, attributes, body = ''] of cellMatches) {
      const reference = attributes.match(/r="([A-Z]+\d+)"/)?.[1] || null;
      const type = attributes.match(/t="([^"]+)"/)?.[1] || 'n';
      let value = '';

      if (type === 's') {
        const index = Number(body.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? -1);
        value = sharedStrings[index] ?? '';
      } else if (type === 'inlineStr') {
        value = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(match => unescapeXml(match[1])).join('');
      } else {
        const raw = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        value = raw === undefined ? '' : unescapeXml(raw);
      }

      const target = reference ? columnIndex(reference) : cells.length;
      while (cells.length < target) cells.push('');
      cells[target] = String(value).trim();
    }
    rows.push(cells);
  }

  // Trim trailing empty rows and columns.
  while (rows.length && rows.at(-1).every(cell => cell === '')) rows.pop();
  return rows;
}

function readWorkbook(path) {
  const entries = readZip(readFileSync(path));
  const sharedStrings = parseSharedStrings(entries.get('xl/sharedStrings.xml'));

  const workbookXml = entries.get('xl/workbook.xml')?.toString('utf8') || '';
  const relsXml = entries.get('xl/_rels/workbook.xml.rels')?.toString('utf8') || '';
  const relationships = new Map(
    [...relsXml.matchAll(/<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"[^>]*\/>/g)]
      .map(match => [match[1], match[2].replace(/^\/?xl\//, '').replace(/^\//, '')])
  );

  const sheets = [];
  for (const match of workbookXml.matchAll(/<sheet\b([^>]*)\/>/g)) {
    const attributes = match[1];
    const name = unescapeXml(attributes.match(/name="([^"]*)"/)?.[1] || `Sheet${sheets.length + 1}`);
    const relationId = attributes.match(/r:id="([^"]+)"/)?.[1];
    const target = relationId ? relationships.get(relationId) : null;
    const key = target ? `xl/${target}` : `xl/worksheets/sheet${sheets.length + 1}.xml`;
    const xml = entries.get(key) || entries.get(`xl/worksheets/sheet${sheets.length + 1}.xml`);
    sheets.push({ name, rows: xml ? parseSheet(xml, sharedStrings) : [] });
  }
  return sheets;
}

// ---------------------------------------------------------------- csv + header

const toCsvLine = cells => cells
  .map(cell => (/[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell))
  .join(',');

// RFC4180-style table reader used for the explicit Link State CSV. Unlike a
// line-based split, quoted cells may safely contain commas and newlines.
function parseCsvTable(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const input = String(text).replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n');
  for (let index = 0; index <= input.length; index++) {
    const char = index === input.length ? '\n' : input[index];
    if (char === '"') {
      if (quoted && input[index + 1] === '"') { cell += '"'; index++; }
      else quoted = !quoted;
      continue;
    }
    if (!quoted && char === ',') { row.push(cell.trim()); cell = ''; continue; }
    if (!quoted && char === '\n') {
      row.push(cell.trim());
      if (row.some(value => value !== '')) rows.push(row);
      row = []; cell = '';
      continue;
    }
    cell += char;
  }
  return rows;
}

const HEADER_HINTS = {
  proxies: [['host', 'ip', 'proxy ip', 'proxy host', 'server', 'address', 'proxy address', 'hostname'],
    ['port', 'proxy port']],
  accounts: [['username', 'account username', 'handle', 'user', 'login', 'account'],
    ['platform', 'network', 'site', 'service', 'display name', 'account display name']]
};

const normalize = value => String(value).toLowerCase().replace(/[\s_\-.]+/g, ' ').trim();

function findHeaderRow(rows, kind) {
  const [primary, secondary] = HEADER_HINTS[kind];
  for (let index = 0; index < Math.min(rows.length, 30); index++) {
    const cells = rows[index].map(normalize);
    if (cells.some(cell => primary.includes(cell)) && cells.some(cell => secondary.includes(cell))) {
      return index;
    }
  }
  // Fall back to the first row that names the main field.
  for (let index = 0; index < Math.min(rows.length, 30); index++) {
    if (rows[index].map(normalize).some(cell => primary.includes(cell))) return index;
  }
  return -1;
}

// ---------------------------------------------------------------- main

const argv = process.argv.slice(2);
const file = argv.find(argument => !argument.startsWith('--'));
const flag = name => argv.some(argument => argument === `--${name}`);
const option = (name, fallback = null) => {
  const match = argv.find(argument => argument.startsWith(`--${name}=`));
  return match ? match.slice(name.length + 3) : fallback;
};

if (!file) {
  console.error('Give me the path to an .xlsx file. See the header of this script for options.');
  process.exit(2);
}

const sheets = readWorkbook(file);

if (flag('analyze')) {
  const byName = new Map(sheets.map(sheet => [sheet.name, sheet]));
  const master = byName.get('Sheet1') || sheets[0];
  const endpointMap = byName.get('Sheet3') || sheets.find(sheet => sheet.rows[0]?.length === 2);
  const deviceMap = byName.get('Sheet2') || sheets.find(sheet => sheet.rows[0]?.some(cell => normalize(cell) === 'device id'));
  const at = (header, name) => header.findIndex(cell => normalize(cell) === normalize(name));
  const counts = values => Object.fromEntries([...values.reduce((map, value) => map.set(value || '(blank)', (map.get(value || '(blank)') || 0) + 1), new Map())]);

  const header = master.rows[0] || [];
  const masterRows = master.rows.slice(1).filter(row => row.some(Boolean));
  const ipAt = at(header, 'IP');
  const portAt = at(header, 'Port');
  const statusAt = at(header, 'Status');
  const duoAt = at(header, 'Duo');
  const accountAt = at(header, 'Username2');
  const c2At = at(header, 'C2');
  const remarksAt = at(header, 'Remarks');
  const endpointOf = row => `${row[ipAt] || ''}:${row[portAt] || ''}`;
  const masterEndpoints = new Map(masterRows.map(row => [endpointOf(row), row]));
  const endpointGroups = counts(masterRows.map(endpointOf));
  const duplicateMaster = Object.values(endpointGroups).filter(count => count > 1).length;
  const duoRows = masterRows.filter(row => row[duoAt]);
  const accountRows = masterRows.filter(row => row[accountAt]);
  const normalizedAccounts = accountRows.map(row => String(row[accountAt]).trim().replace(/^@+/, '').toLowerCase());
  const duplicateAccounts = Object.values(counts(normalizedAccounts)).filter(count => count > 1).length;
  const remarks = masterRows.map(row => String(row[remarksAt] || '').toLowerCase());

  console.log(`Safe workbook analysis: ${file}`);
  console.log('(No passwords, remarks, account names, 2FA seeds, emails, or phone numbers are printed.)\n');
  console.log(`Master (${master.name})`);
  console.log(`  proxy rows:                 ${masterRows.length}`);
  console.log(`  unique endpoints:           ${masterEndpoints.size}`);
  console.log(`  duplicate endpoint groups:  ${duplicateMaster}`);
  console.log(`  proxy statuses:             ${JSON.stringify(counts(masterRows.map(row => row[statusAt])))}`);
  console.log(`  C2 states:                  ${JSON.stringify(counts(masterRows.map(row => row[c2At])))}`);
  console.log(`  rows mapped to Duo labels:  ${duoRows.length}`);
  console.log(`  rows with account username: ${accountRows.length}`);
  console.log(`  duplicate account groups:   ${duplicateAccounts}`);
  console.log(`  Duo rows missing account:   ${duoRows.filter(row => !row[accountAt]).length}`);
  console.log(`  remarks mentioning TikTok:  ${remarks.filter(text => /tiktok/.test(text)).length}`);
  console.log(`  remarks mentioning IG:      ${remarks.filter(text => /\big\b|instagram/.test(text)).length}`);
  console.log(`  remarks mentioning TG:      ${remarks.filter(text => /\btg\b|telegram/.test(text)).length}`);

  if (endpointMap) {
    const mapRows = endpointMap.rows.filter(row => row.some(Boolean));
    const mappedEndpoints = mapRows.map(row => String(row[0] || '').trim()).filter(Boolean);
    const named = mapRows.filter(row => row[1] && !/^—|^-$/.test(String(row[1]).trim()));
    const duplicateMap = Object.values(counts(mappedEndpoints)).filter(count => count > 1).length;
    const unknown = mappedEndpoints.filter(endpoint => !masterEndpoints.has(endpoint));
    const disagreements = named.filter(row => {
      const masterRow = masterEndpoints.get(String(row[0]).trim());
      if (!masterRow || !masterRow[accountAt]) return false;
      return String(masterRow[accountAt]).trim().toLowerCase() !== String(row[1]).trim().toLowerCase();
    });
    console.log(`\nSecondary endpoint map (${endpointMap.name})`);
    console.log(`  rows:                       ${mapRows.length}`);
    console.log(`  unique endpoints:           ${new Set(mappedEndpoints).size}`);
    console.log(`  duplicate endpoint groups:  ${duplicateMap}`);
    console.log(`  rows carrying account name: ${named.length}`);
    console.log(`  endpoints absent from master: ${unknown.length}`);
    console.log(`  named rows disagreeing with master Username2: ${disagreements.length}`);
  }

  if (deviceMap) {
    const deviceHeader = deviceMap.rows[0] || [];
    const assignedAt = at(deviceHeader, 'Assigned proxy');
    const labelAt = at(deviceHeader, 'Device');
    const idAt = at(deviceHeader, 'Device ID');
    const deviceStatusAt = at(deviceHeader, 'Status');
    const deviceRows = deviceMap.rows.slice(1).filter(row => row[idAt]);
    const labels = deviceRows.map(row => row[labelAt]);
    const ids = deviceRows.map(row => row[idAt]);
    const unknownEndpoint = deviceRows.filter(row => !masterEndpoints.has(String(row[assignedAt]).trim()));
    const masterLabelMismatch = deviceRows.filter(row => {
      const masterRow = masterEndpoints.get(String(row[assignedAt]).trim());
      if (!masterRow) return false;
      const left = String(masterRow[duoAt] || '').replace(/\s+no acc$/i, '').trim().toLowerCase();
      const right = String(row[labelAt] || '').replace(/\s+no acc$/i, '').trim().toLowerCase();
      return left && right && left !== right;
    });
    console.log(`\nDuo assignment map (${deviceMap.name})`);
    console.log(`  device mappings:            ${deviceRows.length}`);
    console.log(`  unique device IDs:          ${new Set(ids).size}`);
    console.log(`  unique labels:              ${new Set(labels).size}`);
    console.log(`  device statuses:            ${JSON.stringify(counts(deviceRows.map(row => row[deviceStatusAt])))}`);
    console.log(`  proxy endpoints absent from master: ${unknownEndpoint.length}`);
    console.log(`  labels disagreeing with master Duo column: ${masterLabelMismatch.length}`);

    const hub = option('hub', process.env.OMNI_HUB_URL || 'http://127.0.0.1:3036');
    try {
      const response = await fetch(`${hub}/api/inventory`, { signal: AbortSignal.timeout(15000) });
      const inventory = await response.json();
      const knownIds = new Set((inventory.devices || []).filter(device => device.provider === 'duoplus').map(device => device.providerDeviceId));
      console.log(`  device IDs currently in Omni: ${ids.filter(id => knownIds.has(id)).length} of ${ids.length}`);
      console.log(`  workbook-only device IDs:    ${ids.filter(id => !knownIds.has(id)).length}`);
    } catch {
      console.log('  live Omni comparison:       unavailable');
    }
  }
  process.exit(0);
}

if (flag('verify-secrets')) {
  const master = sheets.find(sheet => sheet.name === 'Sheet1') || sheets[0];
  const header = master.rows[0] || [];
  const passwordAt = header.findIndex(cell => normalize(cell) === 'password');
  const remarksAt = header.findIndex(cell => normalize(cell) === 'remarks');
  const sourcePasswords = new Set(master.rows.slice(1)
    .map(row => passwordAt === -1 ? '' : String(row[passwordAt] || ''))
    .filter(Boolean));
  const sourceRemarks = master.rows.slice(1)
    .map(row => remarksAt === -1 ? '' : String(row[remarksAt] || ''))
    .filter(Boolean);
  const hub = option('hub', process.env.OMNI_HUB_URL || 'http://127.0.0.1:3036');
  const response = await fetch(`${hub}/api/inventory`, { signal: AbortSignal.timeout(30000) });
  const raw = await response.text();
  const inventory = JSON.parse(raw);
  const dbPath = option('db', 'C:\\Users\\ogt\\RealOmni\\omni-device-hub\\hub\\data\\omni-inventory.db');
  const dbBytes = readFileSync(dbPath).toString('latin1');

  const passwordLeaksApi = [...sourcePasswords].filter(value => raw.includes(value)).length;
  const passwordLeaksDb = [...sourcePasswords].filter(value => dbBytes.includes(value)).length;
  const remarkLeaksApi = sourceRemarks.filter(value => raw.includes(value)).length;
  const publicSecretFields = (inventory.proxies || []).filter(proxy =>
    'password' in proxy || 'secret_cipher' in proxy || 'secretCipher' in proxy).length;
  const accountsWithUnexpectedMetadata = (inventory.accounts || []).filter(account =>
    account.metadata && Object.keys(account.metadata).length).length;
  const eventCredentialKeys = (inventory.events || []).filter(event =>
    /password\s*[:=]|2fa\s*[:=]|email password\s*[:=]/i.test(String(event.detail || ''))).length;

  console.log(`Credential verification against ${hub}`);
  console.log('(Values are compared in memory and are never printed.)');
  console.log(`  distinct source proxy passwords checked: ${sourcePasswords.size}`);
  console.log(`  plaintext password matches in GET API:   ${passwordLeaksApi}`);
  console.log(`  plaintext password matches in SQLite:    ${passwordLeaksDb}`);
  console.log(`  full Remarks cells present in GET API:   ${remarkLeaksApi}`);
  console.log(`  public proxies with secret fields:       ${publicSecretFields}`);
  console.log(`  accounts with imported Remarks metadata: ${accountsWithUnexpectedMetadata}`);
  console.log(`  audit events with credential markers:    ${eventCredentialKeys}`);
  console.log(`  proxies reporting password present:      ${(inventory.proxies || []).filter(proxy => proxy.hasSecret).length}`);

  const failed = passwordLeaksApi || passwordLeaksDb || remarkLeaksApi
    || publicSecretFields || accountsWithUnexpectedMetadata || eventCredentialKeys;
  console.log(failed ? '\nFAILED: credential material was found where it must not be.' : '\nPASS: no plaintext credential or Remarks leakage found.');
  process.exit(failed ? 1 : 0);
}

if (flag('reconcile-links')) {
  const linkStateFile = option('link-state');
  if (!linkStateFile) {
    console.error('--reconcile-links requires --link-state=<authoritative.csv>.');
    process.exit(2);
  }

  const table = parseCsvTable(readFileSync(linkStateFile, 'utf8'));
  const linkHeader = table[0] || [];
  const at = (header, name) => header.findIndex(cell => normalize(cell) === normalize(name));
  const stateAt = at(linkHeader, 'Link State');
  const ipAt = at(linkHeader, 'Proxy IP');
  const portAt = at(linkHeader, 'Proxy Port');
  const accountAt = at(linkHeader, 'Account Username');
  if ([stateAt, ipAt, portAt, accountAt].some(index => index === -1)) {
    console.error('The Link State CSV must contain Link State, Proxy IP, Proxy Port, and Account Username columns.');
    process.exit(2);
  }
  const matchedRows = table.slice(1).filter(row => String(row[stateAt] || '').trim().toUpperCase() === 'MATCHED');
  const malformed = matchedRows.filter(row => !row[ipAt] || !row[portAt] || !row[accountAt]);
  if (!matchedRows.length || malformed.length) {
    console.error(`Authoritative MATCHED rows are not usable (matched=${matchedRows.length}, malformed=${malformed.length}).`);
    process.exit(1);
  }

  const deviceMap = sheets.find(sheet => sheet.name === 'Sheet2')
    || sheets.find(sheet => sheet.rows[0]?.some(cell => normalize(cell) === 'device id'));
  if (!deviceMap) {
    console.error('The workbook does not contain the Duo device mapping sheet.');
    process.exit(2);
  }
  const deviceHeader = deviceMap.rows[0] || [];
  const assignedAt = at(deviceHeader, 'Assigned proxy');
  const deviceIdAt = at(deviceHeader, 'Device ID');
  const deviceLabelAt = at(deviceHeader, 'Device');
  const deviceStatusAt = at(deviceHeader, 'Status');
  if (assignedAt === -1 || deviceIdAt === -1) {
    console.error('The Duo mapping sheet must contain Assigned proxy and Device ID columns.');
    process.exit(2);
  }
  const deviceRows = deviceMap.rows.slice(1).filter(row => row[assignedAt] && row[deviceIdAt]);
  const deviceRowsByEndpoint = new Map();
  for (const row of deviceRows) {
    const endpoint = String(row[assignedAt]).trim().toLowerCase();
    const group = deviceRowsByEndpoint.get(endpoint) || [];
    group.push(row);
    deviceRowsByEndpoint.set(endpoint, group);
  }

  const hub = option('hub', process.env.OMNI_HUB_URL || 'http://127.0.0.1:3036');
  const platform = option('platform', 'tiktok').toLowerCase();
  const commit = flag('commit');
  const call = async (path, { method = 'GET', body } = {}) => {
    const response = await fetch(`${hub}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(120000)
    });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const inventoryResponse = await call('/api/inventory');
  if (inventoryResponse.status !== 200) {
    console.error(`Could not read Omni inventory (HTTP ${inventoryResponse.status}).`);
    process.exit(1);
  }
  let inventory = inventoryResponse.data;
  const normalizeUsername = value => String(value || '').trim().replace(/^@+/, '').toLowerCase();
  const buildPlan = currentInventory => {
    const proxiesByEndpoint = new Map((currentInventory.proxies || []).map(proxy => [`${String(proxy.host).toLowerCase()}:${proxy.port}`, proxy]));
    const accountsByKey = new Map((currentInventory.accounts || []).map(account => [`${account.platform}|${account.usernameNormalized}`, account]));
    const devicesByProviderId = new Map((currentInventory.devices || [])
      .filter(device => device.provider === 'duoplus')
      .map(device => [String(device.providerDeviceId), device]));
    const active = (currentInventory.assignments || []).filter(assignment => assignment.active !== false);

    return matchedRows.map(row => {
      const endpoint = `${String(row[ipAt]).trim().toLowerCase()}:${String(row[portAt]).trim()}`;
      const mappedDevices = deviceRowsByEndpoint.get(endpoint) || [];
      const mappedRow = mappedDevices.length === 1 ? mappedDevices[0] : null;
      const device = mappedRow ? devicesByProviderId.get(String(mappedRow[deviceIdAt]).trim()) || null : null;
      const proxy = proxiesByEndpoint.get(endpoint) || null;
      const account = accountsByKey.get(`${platform}|${normalizeUsername(row[accountAt])}`) || null;
      const exact = account && proxy && device
        ? active.find(assignment => assignment.accountId === account.id && assignment.proxyId === proxy.id && assignment.deviceId === device.id)
        : null;
      const conflicts = account && proxy
        ? active.filter(assignment => assignment.accountId === account.id || assignment.proxyId === proxy.id
          || (device && assignment.deviceId === device.id))
        : [];
      return { account, proxy, device, mappedRow, mappedDeviceCount: mappedDevices.length, exact, conflicts };
    });
  };

  let plan = buildPlan(inventory);
  const preSyncUnresolved = plan.filter(item => !item.account || !item.proxy || !item.mappedRow || item.mappedDeviceCount !== 1);
  const preSyncConflicts = plan.filter(item => !item.exact && item.conflicts.length);
  let missingMatchedDevices = plan.filter(item => item.account && item.proxy && item.mappedRow
    && item.mappedDeviceCount === 1 && !item.device);

  if (commit && missingMatchedDevices.length) {
    // A clean pre-import backup may not yet contain a workbook-only Duo device.
    // Sync only devices referenced by authoritative MATCHED rows, while sending
    // the existing Duo set too so no live device is accidentally marked offline.
    if (preSyncUnresolved.length || preSyncConflicts.length) {
      console.error('Nothing was saved because authoritative references or conflicts failed before device synchronization.');
      process.exit(1);
    }
    const duoPhones = (inventory.devices || [])
      .filter(device => device.provider === 'duoplus')
      .map(device => ({
        id: device.providerDeviceId,
        name: device.displayName,
        powerState: device.metadata?.powerState || (device.status === 'online' ? 'on' : 'off'),
        os: device.androidVersion ? `Android ${device.androidVersion}` : null,
        area: device.metadata?.area || null,
        size: device.metadata?.size || null
      }));
    const knownIds = new Set(duoPhones.map(device => String(device.id)));
    for (const item of missingMatchedDevices) {
      const providerId = String(item.mappedRow[deviceIdAt]).trim();
      if (knownIds.has(providerId)) continue;
      duoPhones.push({
        id: providerId,
        name: String(item.mappedRow[deviceLabelAt] || providerId).replace(/\s+no acc$/i, '').trim(),
        powerState: /^on$/i.test(String(item.mappedRow[deviceStatusAt] || '')) ? 'on' : 'off'
      });
      knownIds.add(providerId);
    }
    const sync = await call('/api/inventory/devices/sync', { method: 'POST', body: { duoPhones } });
    if (sync.status !== 200) {
      console.error(`Could not add the authoritative workbook-only Duo device (HTTP ${sync.status}). No assignments were created.`);
      process.exit(1);
    }
    inventory = sync.data.inventory;
    plan = buildPlan(inventory);
    missingMatchedDevices = plan.filter(item => item.mappedRow && !item.device);
  }

  const unresolved = plan.filter(item => !item.account || !item.proxy || !item.mappedRow
    || item.mappedDeviceCount !== 1 || (commit && !item.device));
  const unchanged = plan.filter(item => item.exact);
  const conflicts = plan.filter(item => !item.exact && item.conflicts.length);
  const ready = plan.filter(item => item.account && item.proxy && item.mappedRow && item.mappedDeviceCount === 1
    && !item.exact && !item.conflicts.length);
  const creatable = ready.filter(item => item.device);

  console.log(`${commit ? 'Applying' : 'Previewing'} authoritative Link State mappings at ${hub}`);
  console.log('(No account usernames, proxy endpoints, credentials, or workbook Remarks are printed.)');
  console.log(`  authoritative MATCHED rows:  ${matchedRows.length}`);
  console.log(`  existing device mappings:    ${plan.filter(item => item.device).length}`);
  console.log(`  workbook-only matched devices: ${missingMatchedDevices.length}`);
  console.log(`  device-backed after sync:     ${plan.filter(item => item.device).length + missingMatchedDevices.length}`);
  console.log(`  already exact:               ${unchanged.length}`);
  console.log(`  conflicts (never override):  ${conflicts.length}`);
  console.log(`  unresolved references:       ${unresolved.length}`);
  console.log(`  ready to create after sync:  ${ready.length}`);

  if (!commit) {
    console.log('\nPreview only. Nothing was saved.');
    process.exit(unresolved.length || conflicts.length ? 1 : 0);
  }
  if (unresolved.length || conflicts.length || creatable.length + unchanged.length !== matchedRows.length) {
    console.error('\nNo assignments were saved because the complete authoritative mapping set did not validate cleanly.');
    process.exit(1);
  }

  let created = 0;
  let failed = 0;
  for (const item of creatable) {
    const response = await call('/api/inventory/assignments', {
      method: 'POST',
      body: { accountId: item.account.id, deviceId: item.device.id, proxyId: item.proxy.id, override: false }
    });
    if (response.status === 201) created++;
    else failed++;
  }
  console.log(`\nSaved authoritative mappings: created=${created} unchanged=${unchanged.length} failed=${failed}`);
  // Let Node's fetch handles settle before forced termination on Windows.
  await new Promise(resolve => setTimeout(resolve, 100));
  process.exit(failed ? 1 : 0);
}

if (flag('map-master')) {
  const byName = new Map(sheets.map(sheet => [sheet.name, sheet]));
  const master = byName.get('Sheet1') || sheets[0];
  const deviceMap = byName.get('Sheet2') || sheets.find(sheet => sheet.rows[0]?.some(cell => normalize(cell) === 'device id'));
  if (!master || !deviceMap) {
    console.error('This mapping mode needs Sheet1 (master) and Sheet2 (Duo assignments).');
    process.exit(2);
  }

  const at = (header, name) => header.findIndex(cell => normalize(cell) === normalize(name));
  const masterHeader = master.rows[0];
  const ipAt = at(masterHeader, 'IP');
  const portAt = at(masterHeader, 'Port');
  const proxyUserAt = at(masterHeader, 'Username');
  const accountAt = at(masterHeader, option('account-column', 'Username2'));
  const duoAt = at(masterHeader, 'Duo');
  const masterRows = master.rows.slice(1).filter(row => row[ipAt] && row[portAt]);
  const endpointOf = row => `${String(row[ipAt]).trim()}:${String(row[portAt]).trim()}`;

  const deviceHeader = deviceMap.rows[0];
  const assignedAt = at(deviceHeader, 'Assigned proxy');
  const labelAt = at(deviceHeader, 'Device');
  const idAt = at(deviceHeader, 'Device ID');
  const statusAt = at(deviceHeader, 'Status');
  const deviceRows = deviceMap.rows.slice(1).filter(row => row[idAt]);
  const deviceByEndpoint = new Map(deviceRows.map(row => [String(row[assignedAt]).trim(), row]));

  const hub = option('hub', process.env.OMNI_HUB_URL || 'http://127.0.0.1:3036');
  const platform = option('platform', 'tiktok').toLowerCase();
  const commit = flag('commit');
  const call = async (path, { method = 'GET', body } = {}) => {
    const response = await fetch(`${hub}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(120000)
    });
    const data = await response.json().catch(() => ({}));
    return { status: response.status, data };
  };

  let inventoryResponse = await call('/api/inventory');
  if (inventoryResponse.status !== 200) {
    console.error(`Could not read Omni inventory (HTTP ${inventoryResponse.status}).`);
    process.exit(1);
  }
  let inventory = inventoryResponse.data;

  const workbookDeviceIds = new Set(deviceRows.map(row => String(row[idAt]).trim()));
  const knownDuo = (inventory.devices || []).filter(device => device.provider === 'duoplus');
  const knownIds = new Set(knownDuo.map(device => device.providerDeviceId));
  const missingRows = deviceRows.filter(row => !knownIds.has(String(row[idAt]).trim()));

  if (commit && missingRows.length) {
    // Send the full known set plus workbook-only devices so reconciliation does not
    // mistakenly mark an omitted live device offline.
    const duoPhones = knownDuo.map(device => ({
      id: device.providerDeviceId,
      name: device.displayName,
      powerState: device.metadata?.powerState || (device.status === 'online' ? 'on' : device.status),
      os: device.androidVersion ? `Android ${device.androidVersion}` : null,
      area: device.metadata?.area || null,
      size: device.metadata?.size || null
    }));
    for (const row of missingRows) {
      duoPhones.push({
        id: String(row[idAt]).trim(),
        name: String(row[labelAt] || row[idAt]).replace(/\s+no acc$/i, '').trim(),
        powerState: /^on$/i.test(String(row[statusAt])) ? 'on' : 'off'
      });
    }
    const sync = await call('/api/inventory/devices/sync', { method: 'POST', body: { duoPhones } });
    if (sync.status !== 200) {
      console.error(`Could not add workbook-only Duo devices (HTTP ${sync.status}). Nothing else was mapped.`);
      process.exit(1);
    }
    inventory = sync.data.inventory;
  }

  const normalizeUsername = value => String(value || '').trim().replace(/^@+/, '').toLowerCase();
  const proxiesByEndpoint = new Map((inventory.proxies || []).map(proxy => [`${proxy.host}:${proxy.port}`, proxy]));
  const accountsByKey = new Map((inventory.accounts || []).map(account => [`${account.platform}|${account.usernameNormalized}`, account]));
  const devicesById = new Map((inventory.devices || []).filter(device => device.provider === 'duoplus').map(device => [device.providerDeviceId, device]));
  const active = inventory.assignments || [];

  const plan = [];
  for (const row of masterRows) {
    const username = String(row[accountAt] || '').trim();
    if (!username) continue;
    const endpoint = endpointOf(row);
    const deviceRow = deviceByEndpoint.get(endpoint) || null;
    const proxy = proxiesByEndpoint.get(endpoint) || null;
    const account = accountsByKey.get(`${platform}|${normalizeUsername(username)}`) || null;
    const device = deviceRow ? devicesById.get(String(deviceRow[idAt]).trim()) || null : null;
    const conflicts = account && proxy
      ? active.filter(assignment => assignment.accountId === account.id
          || assignment.proxyId === proxy.id
          || (device && assignment.deviceId === device.id))
      : [];
    const exact = conflicts.find(assignment => assignment.accountId === account?.id
      && assignment.proxyId === proxy?.id
      && assignment.deviceId === (device?.id ?? null));
    plan.push({ endpoint, account, proxy, device, expectedDevice: Boolean(deviceRow), exact, conflicts });
  }

  const unresolved = plan.filter(item => !item.account || !item.proxy || (item.expectedDevice && !item.device));
  const unchanged = plan.filter(item => item.exact);
  const conflicts = plan.filter(item => !item.exact && item.conflicts.length);
  const creatable = plan.filter(item => item.account && item.proxy && (!item.expectedDevice || item.device)
    && !item.exact && !item.conflicts.length);
  const withDevice = plan.filter(item => item.device).length;
  const proxyOnly = plan.filter(item => !item.expectedDevice).length;
  const duoWithoutAccount = deviceRows.filter(row => {
    const endpoint = String(row[assignedAt]).trim();
    const masterRow = masterRows.find(item => endpointOf(item) === endpoint);
    return !masterRow?.[accountAt];
  }).length;

  console.log(`${commit ? 'Applying' : 'Previewing'} Sheet1 account/proxy and Sheet2 Duo mappings at ${hub}`);
  console.log('(No account usernames, proxy endpoints, credentials, or remarks are printed.)');
  console.log(`  platform:                    ${platform}`);
  console.log(`  account/proxy mappings:      ${plan.length}`);
  console.log(`  mappings with Duo device:    ${withDevice}`);
  console.log(`  proxy-only mappings:         ${proxyOnly}`);
  console.log(`  Duo rows with no account:    ${duoWithoutAccount}`);
  console.log(`  workbook-only Duo devices:   ${missingRows.length}`);
  console.log(`  already exact:               ${unchanged.length}`);
  console.log(`  conflicts (never override):  ${conflicts.length}`);
  console.log(`  unresolved references:       ${unresolved.length}`);
  console.log(`  ready to create:             ${creatable.length}`);

  if (!commit) {
    console.log('\nPreview only. Nothing was saved. Import proxies and accounts first, then re-run with --commit.');
    process.exit(unresolved.length || conflicts.length ? 1 : 0);
  }

  let created = 0;
  let failed = 0;
  for (const item of creatable) {
    const response = await call('/api/inventory/assignments', {
      method: 'POST',
      body: { accountId: item.account.id, deviceId: item.device?.id ?? null, proxyId: item.proxy.id, override: false }
    });
    if (response.status === 201) created++;
    else failed++;
  }
  console.log(`\nSaved mappings: created=${created} unchanged=${unchanged.length} blocked=${conflicts.length} failed=${failed}`);
  if (duoWithoutAccount) console.log(`${duoWithoutAccount} Duo device/proxy row(s) remain deliberately unassigned because Sheet1 has no account username.`);
  process.exit(failed || conflicts.length || unresolved.length ? 1 : 0);
}

if (flag('list') || !sheets.length) {
  console.log(`Sheets in ${file}:`);
  for (const [index, sheet] of sheets.entries()) {
    const width = sheet.rows.reduce((widest, row) => Math.max(widest, row.length), 0);
    console.log(`  ${index + 1}. "${sheet.name}" — ${sheet.rows.length} row(s), ${width} column(s)`);
  }
  process.exit(0);
}

const selector = option('sheet');
const sheet = selector
  ? (sheets[Number(selector) - 1] || sheets.find(item => item.name.toLowerCase() === selector.toLowerCase()))
  : sheets[0];
if (!sheet) {
  console.error(`No sheet matched "${selector}". Run with --list to see the names.`);
  process.exit(2);
}

const kind = option('kind', 'proxies');
if (!['proxies', 'accounts'].includes(kind)) {
  console.error('--kind must be proxies or accounts.');
  process.exit(2);
}

// Columns that may contain credentials or free-form account details must never be
// printed by this script. Remarks often embeds passwords, 2FA seeds, emails, and
// phone numbers even when the column name itself does not say "password".
const SECRET_HEADER_PATTERN = /pass|secret|pwd|token|credential|remark|note|detail|2fa|email|phone/i;

if (flag('peek')) {
  console.log(`Sheet "${sheet.name}" — ${sheet.rows.length} row(s)`);
  const secretAt = new Set();
  const first = sheet.rows[0] || [];
  first.forEach((cell, index) => { if (SECRET_HEADER_PATTERN.test(cell)) secretAt.add(index); });
  const limit = Math.min(sheet.rows.length, Number(option('peek-rows', '6')));
  for (let index = 0; index < limit; index++) {
    const cells = sheet.rows[index].map((cell, column) =>
      (secretAt.has(column) && index > 0 && cell ? '********' : cell));
    console.log(`  row ${String(index + 1).padStart(3)}: ${cells.join(' | ')}`);
  }
  if (sheet.rows.length > limit) console.log(`  ... ${sheet.rows.length - limit} more row(s)`);
  if (secretAt.size) console.log(`  (masked ${secretAt.size} credential column(s) in this output)`);
  process.exit(0);
}

const forcedHeader = option('header-row');
const headerRow = forcedHeader ? Number(forcedHeader) - 1 : findHeaderRow(sheet.rows, kind);
if (headerRow < 0) {
  console.error(`Could not find a header row for ${kind} in sheet "${sheet.name}".`);
  console.error(`First row reads: ${sheet.rows[0]?.join(' | ') || '(empty)'}`);
  process.exit(2);
}

let header = sheet.rows[headerRow];
let body = sheet.rows.slice(headerRow + 1).filter(row => row.some(cell => cell !== ''));

// When supplied, Link State is the sole authority for which records belong in
// inventory. The workbook contributes credentials only for the selected proxy
// endpoints; workbook row order, status, Username2, and all other rows carry no
// relationship meaning.
const linkStateFile = option('link-state');
if (linkStateFile) {
  const table = parseCsvTable(readFileSync(linkStateFile, 'utf8'));
  const linkHeader = table[0] || [];
  const linkRows = table.slice(1);
  const at = name => linkHeader.findIndex(cell => normalize(cell) === normalize(name));
  const stateAt = at('Link State');
  const linkIpAt = at('Proxy IP');
  const linkPortAt = at('Proxy Port');
  const linkAccountAt = at('Account Username');
  if ([stateAt, linkIpAt, linkPortAt, linkAccountAt].some(index => index === -1)) {
    console.error('The Link State CSV must contain Link State, Proxy IP, Proxy Port, and Account Username columns.');
    process.exit(2);
  }

  const allowedStates = new Set(['MATCHED', 'UNASSIGNED_PROXY', 'UNASSIGNED_ACCOUNT']);
  const states = linkRows.map(row => String(row[stateAt] || '').trim().toUpperCase());
  const unknownStates = [...new Set(states.filter(state => !allowedStates.has(state)))];
  if (unknownStates.length) {
    console.error(`The Link State CSV contains unsupported state value(s): ${unknownStates.join(', ')}`);
    process.exit(2);
  }

  const matched = linkRows.filter((_, index) => states[index] === 'MATCHED');
  const proxyAuthority = linkRows.filter((_, index) => ['MATCHED', 'UNASSIGNED_PROXY'].includes(states[index]));
  const accountAuthority = linkRows.filter((row, index) =>
    ['MATCHED', 'UNASSIGNED_ACCOUNT'].includes(states[index]) && String(row[linkAccountAt] || '').trim());

  if (kind === 'proxies') {
    const sourceHeader = header;
    const sourceRows = body;
    const sourceIpAt = sourceHeader.findIndex(cell => ['ip', 'proxy ip', 'proxy host'].includes(normalize(cell)));
    const sourcePortAt = sourceHeader.findIndex(cell => ['port', 'proxy port'].includes(normalize(cell)));
    const sourcePasswordAt = sourceHeader.findIndex(cell => ['password', 'proxy password', 'pass', 'proxy pass', 'pwd'].includes(normalize(cell)));
    if (sourceIpAt === -1 || sourcePortAt === -1 || sourcePasswordAt === -1) {
      console.error('The workbook sheet must contain IP, Port, and Password columns for Link State proxy reconciliation.');
      process.exit(2);
    }

    const endpointOf = (row, ipAt, portAt) => `${String(row[ipAt] || '').trim().toLowerCase()}:${String(row[portAt] || '').trim()}`;
    const workbookByEndpoint = new Map();
    for (const row of sourceRows) {
      const endpoint = endpointOf(row, sourceIpAt, sourcePortAt);
      const group = workbookByEndpoint.get(endpoint) || [];
      group.push(row);
      workbookByEndpoint.set(endpoint, group);
    }
    const requiredEndpoints = proxyAuthority.map(row => endpointOf(row, linkIpAt, linkPortAt));
    const repeatedAuthority = requiredEndpoints.filter((endpoint, index) => requiredEndpoints.indexOf(endpoint) !== index);
    const unresolved = requiredEndpoints.filter(endpoint => (workbookByEndpoint.get(endpoint) || []).length !== 1);
    const selected = requiredEndpoints.map(endpoint => workbookByEndpoint.get(endpoint)?.[0]).filter(Boolean);
    const withoutPassword = selected.filter(row => !String(row[sourcePasswordAt] || '').trim());
    if (repeatedAuthority.length || unresolved.length || withoutPassword.length || selected.length !== proxyAuthority.length) {
      console.error('Link State proxy reconciliation failed strict validation. Nothing was sent to Omni.');
      console.error(`  authoritative proxy rows: ${proxyAuthority.length}`);
      console.error(`  repeated authority endpoints: ${new Set(repeatedAuthority).size}`);
      console.error(`  endpoints not found exactly once in workbook: ${unresolved.length}`);
      console.error(`  selected rows without a password: ${withoutPassword.length}`);
      process.exit(1);
    }
    header = sourceHeader;
    body = selected;
  } else {
    // Send only authoritative account rows. Proxy-only rows are excluded before
    // parsing, and no workbook account or Remarks field is consulted.
    header = linkHeader;
    body = accountAuthority;
  }

  console.log(`Link State authority: ${linkStateFile}`);
  console.log(`  MATCHED=${matched.length} UNASSIGNED_PROXY=${proxyAuthority.length - matched.length} UNASSIGNED_ACCOUNT=${accountAuthority.length - matched.length}`);
  console.log(`  selected ${kind}: ${body.length}`);
}

// Some operational workbooks keep the platform account in a provider-specific
// column (this workbook calls it Username2). Build a narrow in-memory CSV for the
// account importer so Remarks — which may contain passwords and 2FA seeds — never
// leaves this process or reaches account metadata.
const accountColumn = kind === 'accounts' && !linkStateFile ? option('account-column') : null;
if (accountColumn) {
  const sourceHeader = header;
  const sourceBody = body;
  const usernameAt = sourceHeader.findIndex(cell => normalize(cell) === normalize(accountColumn));
  if (usernameAt === -1) {
    console.error(`Account column "${accountColumn}" was not found. Available columns: ${sourceHeader.join(', ')}`);
    process.exit(2);
  }
  const ipAt = sourceHeader.findIndex(cell => ['ip', 'proxy ip', 'proxy host'].includes(normalize(cell)));
  const portAt = sourceHeader.findIndex(cell => ['port', 'proxy port'].includes(normalize(cell)));
  const proxyUserAt = sourceHeader.findIndex(cell => ['username', 'proxy username', 'proxy user'].includes(normalize(cell)));
  header = ['Username', 'Proxy IP', 'Proxy Port', 'Proxy Username'];
  body = sourceBody.map(row => [
    row[usernameAt] || '',
    ipAt === -1 ? '' : (row[ipAt] || ''),
    portAt === -1 ? '' : (row[portAt] || ''),
    proxyUserAt === -1 ? '' : (row[proxyUserAt] || '')
  ]);
}

const csv = [toCsvLine(header), ...body.map(toCsvLine)].join('\n');

const secretColumns = header
  .map((name, index) => ({ name, index }))
  .filter(column => SECRET_HEADER_PATTERN.test(column.name));

console.log(`Workbook: ${file}`);
console.log(`Sheet:    "${sheet.name}" (${sheets.length} sheet(s) in the file)`);
console.log(`Header:   row ${headerRow + 1} — ${header.join(' | ')}`);
console.log(`Rows:     ${body.length} data row(s)`);
console.log(`Secrets:  ${secretColumns.length
  ? `${secretColumns.length} credential column(s) detected (${secretColumns.map(column => column.name).join(', ')}); values are never printed`
  : 'no credential column detected in the header'}`);

const hub = option('hub', process.env.OMNI_HUB_URL || 'http://127.0.0.1:3036');
const commit = flag('commit');
const payload = { text: csv, commit };
if (kind === 'proxies') payload.defaultProtocol = option('protocol', 'http');
else if (option('platform')) payload.defaultPlatform = option('platform');

const response = await fetch(`${hub}/api/inventory/${kind}/import`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(payload),
  signal: AbortSignal.timeout(120000)
});
const result = await response.json().catch(() => ({}));

console.log(`\n${commit ? 'IMPORT' : 'PREVIEW'} -> ${hub}/api/inventory/${kind}/import  (HTTP ${response.status})`);

if (!response.ok) {
  console.log(`  ${result.error || 'The importer refused this file.'}`);
  for (const row of result.invalidRows || []) {
    console.log(`  line ${row.lineNumber}: ${row.errors.join(' ')}`);
  }
  console.log('\nNothing was saved.');
  process.exit(1);
}

const summary = result.summary || {};
console.log(`  detected format: ${result.format}`);
console.log(`  rows read:       ${summary.total}`);
console.log(`  readable:        ${summary.valid}`);
console.log(`  new to Omni:     ${summary.new}`);
console.log(`  already known:   ${summary.existing}`);
console.log(`  repeated here:   ${summary.duplicateInFile} (in ${summary.duplicateGroups} group(s))`);
console.log(`  unreadable:      ${summary.invalid}`);
console.log(`  skipped:         ${summary.skipped}`);

if (kind === 'proxies') {
  const withSecret = (result.rows || []).filter(row => row.proxy.hasSecret).length;
  const countries = [...new Set((result.rows || []).map(row => row.proxy.country).filter(Boolean))];
  const protocols = [...new Set((result.rows || []).map(row => row.proxy.protocol))];
  console.log(`  with a password: ${withSecret} of ${(result.rows || []).length}`);
  console.log(`  protocols:       ${protocols.join(', ') || 'none'}`);
  console.log(`  countries:       ${countries.join(', ') || 'none listed'}`);
}

for (const row of result.invalidRows || []) {
  console.log(`  UNREADABLE line ${row.lineNumber}: ${row.errors.join(' ')}`);
}
for (const group of result.duplicateGroups || []) {
  console.log(`  REPEATED lines ${group.lineNumbers.join(', ')} (only the first would be saved)`);
}
if ((result.skippedRows || []).length) {
  console.log(`  SKIPPED lines: ${result.skippedRows.map(row => row.lineNumber).join(', ')}`);
}

if (commit && result.written) {
  console.log(`\nSaved. created=${result.written.created} updated=${result.written.updated} unchanged=${result.written.unchanged}`
    + (result.written.secretsUpdated !== undefined ? ` passwordsUpdated=${result.written.secretsUpdated}` : ''));
} else {
  console.log('\nPreview only. Nothing was saved. Re-run with --commit to save.');
}
