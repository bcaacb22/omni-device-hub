// Parsing, normalization, and validation for pasted or CSV inventory input.
//
// Everything here is pure: text in, structured rows out. No database, no network.
// Every returned row carries its 1-based source line number so the UI can point the
// operator at the exact bad line instead of failing the whole paste anonymously.

import { PROTOCOLS, PLATFORMS } from '../storage/migrations.mjs';

const PROXY_STATUSES = ['unknown', 'active', 'dead', 'disabled'];
const ACCOUNT_STATUSES = ['unknown', 'connected', 'disconnected', 'warming', 'error', 'banned'];

// ---------------------------------------------------------------- delimited text

// Minimal RFC4180-style reader: handles quoted fields, escaped quotes, and CRLF.
export function splitDelimitedLine(line, delimiter) {
  const cells = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') { cell += '"'; index++; }
        else quoted = false;
      } else cell += char;
      continue;
    }
    if (char === '"') { quoted = true; continue; }
    if (char === delimiter) { cells.push(cell); cell = ''; continue; }
    cell += char;
  }
  cells.push(cell);
  return cells.map(value => value.trim());
}

export function detectDelimiter(line) {
  const counts = [
    [',', (line.match(/,/g) || []).length],
    ['\t', (line.match(/\t/g) || []).length],
    [';', (line.match(/;/g) || []).length],
    ['|', (line.match(/\|/g) || []).length]
  ].sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ',';
}

// Splits CSV into logical records, not physical lines. Quoted cells may contain
// newlines (the account Remarks column does), and those newlines must stay inside
// their cell instead of becoming fake inventory rows. `lineNumber` is the physical
// line where the logical record begins, so validation still points to the source.
function sourceLines(text) {
  const input = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n');
  const records = [];
  let raw = '';
  let quoted = false;
  let lineNumber = 1;
  let recordLine = 1;

  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (char === '"') {
      if (quoted && input[index + 1] === '"') {
        raw += '""';
        index++;
        continue;
      }
      quoted = !quoted;
      raw += char;
      continue;
    }
    if (char === '\n') {
      if (quoted) raw += char;
      else {
        if (raw.trim() && !/^\s*(#|\/\/)/.test(raw)) records.push({ lineNumber: recordLine, raw });
        raw = '';
        recordLine = lineNumber + 1;
      }
      lineNumber++;
      continue;
    }
    raw += char;
  }

  if (raw.trim() && !/^\s*(#|\/\/)/.test(raw)) records.push({ lineNumber: recordLine, raw });
  return records;
}

const normalizeHeader = value => String(value).toLowerCase().replace(/[\s_\-.]+/g, ' ').trim();

// Header aliases. "proxy type" is deliberately NOT a protocol alias: in the existing
// C2 export that column holds "residential", which is a network kind, not a scheme.
const PROXY_HEADERS = {
  protocol: ['protocol', 'scheme', 'proxy protocol', 'proxy scheme', 'proxy schema'],
  host: ['host', 'ip', 'proxy ip', 'proxy host', 'server', 'address', 'proxy address', 'hostname'],
  port: ['port', 'proxy port'],
  username: ['username', 'user', 'login', 'proxy username', 'proxy user', 'proxy login'],
  password: ['password', 'pass', 'proxy password', 'proxy pass', 'secret', 'pwd'],
  country: ['country', 'proxy country', 'geo', 'region', 'location'],
  status: ['status', 'proxy status', 'state'],
  label: ['label', 'name', 'note', 'notes', 'tag', 'proxy label'],
  kind: ['proxy type', 'type', 'network type', 'proxy kind'],
  lastChecked: ['proxy last checked et', 'last checked', 'last checked et', 'proxy last checked'],
  accountUsername: ['account username', 'account', 'assigned account']
};

const ACCOUNT_HEADERS = {
  platform: ['platform', 'network', 'site', 'service'],
  username: ['username', 'account username', 'handle', 'user', 'login', 'account'],
  displayName: ['display name', 'account display name', 'name', 'label', 'full name'],
  status: ['status', 'account status', 'state'],
  transport: ['transport', 'execution', 'mode'],
  externalId: ['external id', 'account id', 'id', 'platform id'],
  proxyHost: ['proxy ip', 'proxy host', 'proxy address'],
  proxyPort: ['proxy port'],
  proxyUsername: ['proxy username', 'proxy user'],
  lastLogin: ['last login', 'last inbox sync et', 'last login et'],
  // Never aliased to "proxy password". Account secrets are sealed on import.
  password: ['account password', 'login password', 'password', 'pass', 'pwd'],
  totp: ['2fa', '2fa seed', 'totp', 'totp seed', 'otp seed', 'authenticator', 'authenticator seed', '2fa secret', 'otp secret']
};

function mapHeader(cells, definitions) {
  const normalized = cells.map(normalizeHeader);
  const mapping = {};
  for (const [field, aliases] of Object.entries(definitions)) {
    const index = normalized.findIndex(cell => aliases.includes(cell));
    if (index !== -1) mapping[field] = index;
  }
  return mapping;
}

// A header row is only accepted if it names a field we actually need.
function looksLikeHeader(cells, definitions, required) {
  const mapping = mapHeader(cells, definitions);
  return required.some(field => mapping[field] !== undefined);
}

// ---------------------------------------------------------------- field validation

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

export function validateHost(value) {
  const host = String(value ?? '').trim().toLowerCase();
  if (!host) return { error: 'Proxy host is missing.' };
  const ipv4 = host.match(IPV4);
  if (ipv4) {
    const octets = ipv4.slice(1, 5).map(Number);
    if (octets.some(octet => octet > 255)) return { error: `"${host}" is not a valid IPv4 address.` };
    return { value: host };
  }
  if (host.includes('[') || host.split(':').length > 1) return { error: 'IPv6 proxy hosts are not supported yet.' };
  if (!HOSTNAME.test(host)) return { error: `"${host}" is not a valid host or IP address.` };
  return { value: host };
}

export function validatePort(value) {
  const text = String(value ?? '').trim();
  if (!text) return { error: 'Proxy port is missing.' };
  if (!/^\d+$/.test(text)) return { error: `Port "${text}" is not a number.` };
  const port = Number(text);
  if (port < 1 || port > 65535) return { error: `Port ${port} is outside 1-65535.` };
  return { value: port };
}

export function validateProtocol(value, fallback = 'http') {
  const text = String(value ?? '').trim().toLowerCase().replace(/:\/\/$/, '');
  if (!text) return { value: fallback };
  const alias = { socks: 'socks5', 'socks5h': 'socks5', 'socks4a': 'socks4', http2: 'http' }[text] || text;
  if (!PROTOCOLS.includes(alias)) {
    return { error: `Protocol "${text}" is not supported. Use ${PROTOCOLS.join(', ')}.` };
  }
  return { value: alias };
}

export function normalizeStatus(value, allowed, fallback = 'unknown') {
  const text = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!text) return fallback;
  const alias = { alive: 'active', ok: 'active', good: 'active', up: 'active', online: 'active',
    bad: 'dead', down: 'dead', failed: 'dead', offline: 'dead', off: 'disabled', paused: 'disabled',
    logged_out: 'disconnected', logged_in: 'connected', warmup: 'warming', warm: 'warming' }[text] || text;
  return allowed.includes(alias) ? alias : fallback;
}

export function normalizePlatform(value) {
  const text = String(value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (!text) return { error: 'Platform is missing. Choose a default platform for this import.' };
  const alias = { ig: 'instagram', insta: 'instagram', fb: 'facebook', meta: 'facebook',
    tt: 'tiktok', snap: 'snapchat', sc: 'snapchat', tg: 'telegram', dc: 'discord', ds: 'discord' }[text] || text;
  if (!PLATFORMS.includes(alias)) {
    return { error: `Platform "${value}" is not supported. Use ${PLATFORMS.join(', ')}.` };
  }
  return { value: alias };
}

// Account identity key. Case and a leading @ must not create a second account.
export function normalizeUsername(value) {
  return String(value ?? '').trim().replace(/^@+/, '').toLowerCase();
}

export function validateAccountUsername(value) {
  const raw = String(value ?? '').trim().replace(/^@+/, '');
  if (!raw) return { error: 'Account username is missing.' };
  if (raw.length > 190) return { error: 'Account username is unusually long.' };
  if (/\s/.test(raw)) return { error: `Username "${raw}" contains spaces.` };
  return { value: raw, normalized: raw.toLowerCase() };
}

function parseTimestamp(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const parsed = new Date(text.replace(' ', 'T'));
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

// ---------------------------------------------------------------- proxy endpoints

// Accepted shapes:
//   protocol://user:pass@host:port
//   user:pass@host:port
//   host:port:user:pass
//   host:port:user
//   host:port
export function parseProxyEndpoint(text, defaultProtocol = 'http') {
  const errors = [];
  let rest = String(text ?? '').trim();
  if (!rest) return { errors: ['Line is empty.'] };

  let protocol = defaultProtocol;
  const scheme = rest.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (scheme) {
    const checked = validateProtocol(scheme[1], defaultProtocol);
    if (checked.error) errors.push(checked.error); else protocol = checked.value;
    rest = rest.slice(scheme[0].length);
  }
  rest = rest.replace(/\/+$/, '');

  let username = '';
  let password = '';
  let endpoint = rest;

  if (rest.includes('@')) {
    const at = rest.lastIndexOf('@');
    const credentials = rest.slice(0, at);
    endpoint = rest.slice(at + 1);
    const colon = credentials.indexOf(':');
    username = colon === -1 ? credentials : credentials.slice(0, colon);
    password = colon === -1 ? '' : credentials.slice(colon + 1);
  }

  const parts = endpoint.split(':');
  let hostText = parts[0];
  let portText = parts[1];

  if (!rest.includes('@')) {
    if (parts.length === 3) { username = parts[2]; }
    else if (parts.length === 4) { username = parts[2]; password = parts[3]; }
    else if (parts.length > 4) errors.push('Too many ":" separated fields to read this proxy.');
  } else if (parts.length > 2) {
    errors.push('Too many ":" separated fields after the "@" in this proxy.');
  }

  const host = validateHost(hostText);
  if (host.error) errors.push(host.error);
  const port = validatePort(portText);
  if (port.error) errors.push(port.error);

  if (errors.length) return { errors };
  return {
    value: {
      protocol,
      host: host.value,
      port: port.value,
      username: String(username || '').trim(),
      password: String(password || '')
    },
    errors: []
  };
}

export const proxyIdentity = proxy =>
  `${proxy.protocol}://${proxy.host}:${proxy.port}|${proxy.username || ''}`;

export const accountIdentity = account => `${account.platform}|${account.usernameNormalized}`;

// Public label for a proxy. Never includes the password.
export const proxyDisplay = proxy =>
  `${proxy.protocol}://${proxy.username ? `${proxy.username}@` : ''}${proxy.host}:${proxy.port}`;

// ---------------------------------------------------------------- row builders

function blankRow(fields) {
  return fields.every(value => String(value ?? '').trim() === '');
}

function buildProxyRow(line, cells, mapping, options) {
  const cell = field => (mapping[field] === undefined ? '' : String(cells[mapping[field]] ?? '').trim());
  const errors = [];

  if (blankRow([cell('host'), cell('port'), cell('username'), cell('password')])) {
    return { lineNumber: line.lineNumber, status: 'skipped', reason: 'No proxy columns on this row.', errors: [] };
  }

  const protocol = validateProtocol(cell('protocol') || options.defaultProtocol, options.defaultProtocol);
  if (protocol.error) errors.push(protocol.error);
  const host = validateHost(cell('host'));
  if (host.error) errors.push(host.error);
  const port = validatePort(cell('port'));
  if (port.error) errors.push(port.error);
  if (errors.length) return { lineNumber: line.lineNumber, status: 'invalid', errors };

  const metadata = {};
  if (cell('kind')) metadata.kind = cell('kind');
  if (cell('accountUsername')) metadata.csvAccountUsername = cell('accountUsername');

  return {
    lineNumber: line.lineNumber,
    status: 'ok',
    errors: [],
    value: {
      protocol: protocol.value,
      host: host.value,
      port: port.value,
      username: cell('username'),
      password: cell('password'),
      country: cell('country') || options.defaultCountry || null,
      status: normalizeStatus(cell('status'), PROXY_STATUSES, options.defaultStatus || 'unknown'),
      label: cell('label') || null,
      lastCheckedAt: parseTimestamp(cell('lastChecked')),
      metadata
    }
  };
}

function buildAccountRow(line, cells, mapping, options) {
  const cell = field => (mapping[field] === undefined ? '' : String(cells[mapping[field]] ?? '').trim());
  const errors = [];

  if (blankRow([cell('username'), cell('externalId')])) {
    return { lineNumber: line.lineNumber, status: 'skipped', reason: 'No account columns on this row.', errors: [] };
  }

  const platform = normalizePlatform(cell('platform') || options.defaultPlatform);
  if (platform.error) errors.push(platform.error);
  const username = validateAccountUsername(cell('username'));
  if (username.error) errors.push(username.error);
  if (!platform.error && platform.value === 'instagram' && username.value
      && !/^[A-Za-z0-9._]{1,30}$/.test(username.value)) {
    errors.push(`Instagram username "${username.value}" is not valid.`);
  }
  if (errors.length) return { lineNumber: line.lineNumber, status: 'invalid', errors };

  const proxyHint = cell('proxyHost') && cell('proxyPort')
    ? { host: cell('proxyHost').toLowerCase(), port: Number(cell('proxyPort')), username: cell('proxyUsername') }
    : null;

  return {
    lineNumber: line.lineNumber,
    status: 'ok',
    errors: [],
    value: {
      platform: platform.value,
      username: username.value,
      usernameNormalized: username.normalized,
      displayName: cell('displayName') || null,
      externalId: cell('externalId') || null,
      status: normalizeStatus(cell('status'), ACCOUNT_STATUSES, options.defaultStatus || 'unknown'),
      transport: cell('transport') || null,
      lastLoginAt: parseTimestamp(cell('lastLogin')),
      password: cell('password') || '',
      totp: cell('totp') || '',
      proxyHint,
      metadata: {}
    }
  };
}

// ---------------------------------------------------------------- entry points

export function parseProxyInput(text, options = {}) {
  const settings = { defaultProtocol: 'http', ...options };
  const protocolCheck = validateProtocol(settings.defaultProtocol, 'http');
  if (protocolCheck.error) return { format: 'unknown', header: null, rows: [], fatal: protocolCheck.error };
  settings.defaultProtocol = protocolCheck.value;

  const lines = sourceLines(text);
  if (!lines.length) return { format: 'empty', header: null, rows: [] };

  const delimiter = detectDelimiter(lines[0].raw);
  const firstCells = splitDelimitedLine(lines[0].raw, delimiter);
  const hasHeader = looksLikeHeader(firstCells, PROXY_HEADERS, ['host', 'port']);

  if (hasHeader) {
    const mapping = mapHeader(firstCells, PROXY_HEADERS);
    const rows = lines.slice(1).map(line =>
      buildProxyRow(line, splitDelimitedLine(line.raw, delimiter), mapping, settings));
    return { format: 'csv', header: firstCells, mapping, rows };
  }

  // No header: treat every line as a proxy endpoint string.
  const rows = lines.map(line => {
    const parsed = parseProxyEndpoint(line.raw, settings.defaultProtocol);
    if (parsed.errors.length) return { lineNumber: line.lineNumber, status: 'invalid', errors: parsed.errors };
    return {
      lineNumber: line.lineNumber,
      status: 'ok',
      errors: [],
      value: {
        ...parsed.value,
        country: settings.defaultCountry || null,
        status: settings.defaultStatus || 'unknown',
        label: null,
        lastCheckedAt: null,
        metadata: {}
      }
    };
  });
  return { format: 'lines', header: null, rows };
}

export function parseAccountInput(text, options = {}) {
  const settings = { ...options };
  const lines = sourceLines(text);
  if (!lines.length) return { format: 'empty', header: null, rows: [] };

  const delimiter = detectDelimiter(lines[0].raw);
  const firstCells = splitDelimitedLine(lines[0].raw, delimiter);
  const hasHeader = looksLikeHeader(firstCells, ACCOUNT_HEADERS, ['username', 'platform']);

  if (hasHeader) {
    const mapping = mapHeader(firstCells, ACCOUNT_HEADERS);
    const rows = lines.slice(1).map(line =>
      buildAccountRow(line, splitDelimitedLine(line.raw, delimiter), mapping, settings));
    return { format: 'csv', header: firstCells, mapping, rows };
  }

  // No header: "platform,username[,display name]" or a bare username per line,
  // also accepting "platform:username".
  const rows = lines.map(line => {
    let cells = splitDelimitedLine(line.raw, delimiter);
    if (cells.length === 1 && cells[0].includes(':')) {
      const colon = cells[0].indexOf(':');
      cells = [cells[0].slice(0, colon), cells[0].slice(colon + 1)];
    }
    const looksPlatform = cells.length > 1 && !normalizePlatform(cells[0]).error;
    const mapping = looksPlatform
      ? { platform: 0, username: 1, displayName: cells.length > 2 ? 2 : undefined }
      : { username: 0, displayName: cells.length > 1 ? 1 : undefined };
    return buildAccountRow(line, cells, mapping, settings);
  });
  return { format: 'lines', header: null, rows };
}

// Groups duplicate identities inside a single submission so preview can show them
// before anything touches the database.
export function findBatchDuplicates(rows, identify) {
  const seen = new Map();
  for (const row of rows) {
    if (row.status !== 'ok') continue;
    const key = identify(row.value);
    if (!seen.has(key)) seen.set(key, []);
    seen.get(key).push(row.lineNumber);
  }
  const groups = [];
  for (const [key, lineNumbers] of seen) {
    if (lineNumbers.length > 1) groups.push({ key, lineNumbers, count: lineNumbers.length });
  }
  return groups;
}

export { PROXY_STATUSES, ACCOUNT_STATUSES };
