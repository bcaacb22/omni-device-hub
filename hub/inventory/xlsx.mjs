import { inflateRawSync } from 'node:zlib';
import { posix } from 'node:path';

const MAX_BASE64_CHARS = 8 * 1024 * 1024;
const MAX_ENTRIES = 1000;
const MAX_ENTRY_BYTES = 6 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_ROWS = 5000;
const MAX_COLUMNS = 100;

function decodeEntities(value) {
  return String(value ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, decimal) => String.fromCodePoint(Number(decimal)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function attr(attributes, name) {
  const match = String(attributes).match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`, 'i'));
  return match ? decodeEntities(match[1]) : null;
}

function columnIndex(reference) {
  const letters = String(reference).match(/^[A-Z]+/i)?.[0]?.toUpperCase();
  if (!letters) return null;
  let index = 0;
  for (const letter of letters) index = index * 26 + letter.charCodeAt(0) - 64;
  return index - 1;
}

function readArchive(buffer) {
  const min = Math.max(0, buffer.length - 65_557);
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= min; offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) throw new Error('The XLSX file is not a readable ZIP archive.');
  const entriesCount = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (entriesCount > MAX_ENTRIES || centralOffset + centralSize > buffer.length) throw new Error('The XLSX archive is too large or malformed.');

  const entries = new Map();
  let offset = centralOffset;
  let totalBytes = 0;
  for (let index = 0; index < entriesCount; index++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('The XLSX central directory is malformed.');
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8').replaceAll('\\', '/');
    if (flags & 1) throw new Error('Encrypted XLSX files are not supported.');
    if (![0, 8].includes(method)) throw new Error(`The XLSX contains unsupported compression method ${method}.`);
    if (uncompressedSize > MAX_ENTRY_BYTES || compressedSize > MAX_ENTRY_BYTES) throw new Error('The XLSX contains an oversized file.');
    totalBytes += uncompressedSize;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error('The XLSX expands beyond the safe import limit.');
    entries.set(name, { name, method, compressedSize, uncompressedSize, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }

  const read = name => {
    const entry = entries.get(name);
    if (!entry) return null;
    const start = entry.localOffset;
    if (buffer.readUInt32LE(start) !== 0x04034b50) throw new Error(`The XLSX entry ${name} is malformed.`);
    const nameLength = buffer.readUInt16LE(start + 26);
    const extraLength = buffer.readUInt16LE(start + 28);
    const dataStart = start + 30 + nameLength + extraLength;
    const compressed = buffer.subarray(dataStart, dataStart + entry.compressedSize);
    const output = entry.method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES });
    if (output.length !== entry.uncompressedSize) throw new Error(`The XLSX entry ${name} has an invalid size.`);
    return output;
  };
  return { entries, read };
}

function textRuns(xml) {
  return [...String(xml).matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/gi)].map(match => decodeEntities(match[1])).join('');
}

function parseSharedStrings(xml) {
  if (!xml) return [];
  return [...xml.matchAll(/<(?:\w+:)?si(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?si>/gi)].map(match => textRuns(match[1]));
}

function targetSheet(archive, expectedSheetName) {
  const workbook = archive.read('xl/workbook.xml')?.toString('utf8');
  const relationships = archive.read('xl/_rels/workbook.xml.rels')?.toString('utf8');
  if (!workbook || !relationships) throw new Error('The XLSX workbook metadata is missing.');
  const sheets = [...workbook.matchAll(/<(?:\w+:)?sheet\b([^>]*)\/?\s*>/gi)].map(match => ({
    name: attr(match[1], 'name'), relationshipId: attr(match[1], 'r:id')
  }));
  const selected = sheets.find(sheet => sheet.name?.toLowerCase() === expectedSheetName.toLowerCase());
  if (!selected) throw new Error(`The XLSX must contain a sheet named "${expectedSheetName}".`);
  const rels = new Map([...relationships.matchAll(/<Relationship\b([^>]*)\/?\s*>/gi)].map(match => [attr(match[1], 'Id'), attr(match[1], 'Target')]));
  const target = rels.get(selected.relationshipId);
  if (!target || target.includes('://')) throw new Error(`The "${expectedSheetName}" sheet relationship is invalid.`);
  return posix.normalize(posix.join('xl', target.replace(/^\//, '').replace(/^xl\//, '')));
}

function parseRows(xml, sharedStrings) {
  const rows = [];
  for (const rowMatch of String(xml).matchAll(/<(?:\w+:)?row\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?row>/gi)) {
    const rowNumber = Number(attr(rowMatch[1], 'r') || rows.length + 1);
    if (rowNumber > MAX_ROWS) throw new Error(`The XLSX exceeds the ${MAX_ROWS}-row import limit.`);
    const row = [];
    for (const cellMatch of rowMatch[2].matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/gi)) {
      const reference = attr(cellMatch[1], 'r');
      const index = columnIndex(reference);
      if (index === null || index >= MAX_COLUMNS) throw new Error(`The XLSX exceeds the ${MAX_COLUMNS}-column import limit.`);
      const type = attr(cellMatch[1], 't');
      const body = cellMatch[2] || '';
      const raw = body.match(/<(?:\w+:)?v>([\s\S]*?)<\/(?:\w+:)?v>/i)?.[1] ?? '';
      let value;
      if (type === 's') value = sharedStrings[Number(raw)] ?? '';
      else if (type === 'inlineStr') value = textRuns(body);
      else if (type === 'b') value = raw === '1' ? 'TRUE' : 'FALSE';
      else value = decodeEntities(raw);
      row[index] = value;
    }
    rows.push(row);
  }
  return rows;
}

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function xlsxBase64ToCsv(fileBase64, expectedSheetName) {
  if (typeof fileBase64 !== 'string' || !fileBase64.trim()) throw new Error('Choose an XLSX file first.');
  if (fileBase64.length > MAX_BASE64_CHARS || !/^[A-Za-z0-9+/\r\n]+={0,2}$/.test(fileBase64)) throw new Error('The XLSX upload is invalid or too large.');
  const buffer = Buffer.from(fileBase64.replace(/\s/g, ''), 'base64');
  if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) throw new Error('The uploaded file is not an XLSX workbook.');
  const archive = readArchive(buffer);
  if ([...archive.entries.keys()].some(name => /(^|\/)vbaProject\.bin$/i.test(name))) throw new Error('Macro-enabled workbooks are not accepted. Use the provided .xlsx template.');
  const sharedStrings = parseSharedStrings(archive.read('xl/sharedStrings.xml')?.toString('utf8'));
  const sheetPath = targetSheet(archive, expectedSheetName);
  const sheetXml = archive.read(sheetPath)?.toString('utf8');
  if (!sheetXml) throw new Error(`The "${expectedSheetName}" sheet could not be read.`);
  const rows = parseRows(sheetXml, sharedStrings);
  const required = expectedSheetName === 'Accounts' ? ['platform', 'username'] : ['protocol', 'address', 'port'];
  const headerIndex = rows.findIndex(row => required.every(header => row.some(value => String(value ?? '').trim().toLowerCase() === header)));
  if (headerIndex < 0) throw new Error(`The "${expectedSheetName}" sheet does not contain the expected template headers.`);
  const populated = rows.slice(headerIndex).filter((row, index) => index === 0 || row.some(value => String(value ?? '').trim()));
  if (populated.length < 2) throw new Error(`The "${expectedSheetName}" sheet has no data rows to preview.`);
  return populated.map(row => row.map(csvCell).join(',')).join('\n');
}

export const XLSX_IMPORT_LIMITS = { maxBase64Chars: MAX_BASE64_CHARS, maxRows: MAX_ROWS, maxColumns: MAX_COLUMNS };
