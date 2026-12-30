import zlib from 'node:zlib';
import Papa from 'papaparse';

/**
 * Reads the file behind the Export button of one Search Console reason: a ZIP (Table.csv with the URLs, Metadata.csv with the reason,
 * Chart.csv) or just the CSV. Headers are translated to the account's language, so the URL column is found by its content.
 */
export class ExportFileError extends Error {
  constructor(code, message) { super(message); this.name = 'ExportFileError'; this.code = code; }
}
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_CSV_BYTES = 20 * 1024 * 1024;
const MAX_ENTRIES = 20;
const MAX_ROWS = 50_000;
const damaged = () => new ExportFileError('BAD_ZIP', 'This ZIP file is damaged or is not a Search Console export.');

/** The .csv files of a ZIP. Sizes are limited while unpacking, so a small file cannot unpack into a huge one. */
function csvFilesInZip(buf) {
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i -= 1) if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw damaged();
  const count = buf.readUInt16LE(end + 10);
  if (count > MAX_ENTRIES) throw new ExportFileError('BAD_ZIP', 'This ZIP holds too many files to be a Search Console export.');
  const files = [];
  try {
    let at = buf.readUInt32LE(end + 16);
    let room = MAX_CSV_BYTES;
    for (let i = 0; i < count; i += 1) {
      if (buf.readUInt32LE(at) !== 0x02014b50) throw damaged();
      const encrypted = buf.readUInt16LE(at + 8) & 1;
      const method = buf.readUInt16LE(at + 10);
      const size = buf.readUInt32LE(at + 20);
      const nameLength = buf.readUInt16LE(at + 28);
      const local = buf.readUInt32LE(at + 42);
      const name = buf.toString('utf8', at + 46, at + 46 + nameLength);
      at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
      if (!/\.csv$/i.test(name) || encrypted) continue;
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const packed = buf.subarray(start, start + size);
      let content;
      if (method === 0) content = packed;
      else if (method === 8) content = zlib.inflateRawSync(packed, { maxOutputLength: Math.max(1, room) });
      else throw damaged();
      room -= content.length;
      if (room < 0) throw damaged();
      files.push(content);
    }
  } catch (error) {
    throw error instanceof ExportFileError ? error : damaged();
  }
  return files;
}

const decode = (buf) => (buf[0] === 0xff && buf[1] === 0xfe ? buf.toString('utf16le') : buf.toString('utf8')).replace(/^\uFEFF/, '');
const isUrl = (v) => /^https?:\/\/\S+$/i.test(String(v ?? '').trim());

function readCsv(buf) {
  const text = decode(buf);
  if (text.includes('\0')) throw new ExportFileError('NOT_CSV', 'This is not a readable CSV file.');
  return Papa.parse(text, { skipEmptyLines: 'greedy' }).data.filter(Array.isArray);
}

/** The column that holds web addresses in at least half of its rows, or -1. */
function urlColumn(rows) {
  const body = rows.slice(isUrl(rows[0]?.[0]) ? 0 : 1);
  const width = Math.min(20, Math.max(0, ...rows.slice(0, 50).map((r) => r.length)));
  for (let c = 0; c < width; c += 1) {
    const hits = body.filter((r) => isUrl(r[c])).length;
    if (hits && hits >= body.length / 2) return c;
  }
  return -1;
}

/** @returns {{ urls: string[], issue: string|null }} */
export function parseSearchConsoleExport(buffer) {
  if (!buffer?.length) throw new ExportFileError('EMPTY_FILE', 'The file is empty.');
  const zipped = buffer.length > 22 && buffer.readUInt32LE(0) === 0x04034b50;
  const tables = (zipped ? csvFilesInZip(buffer) : [buffer]).map(readCsv);
  if (!tables.length) throw new ExportFileError('NO_CSV', 'There is no CSV file in this ZIP.');
  let urls = null;
  let issue = null;
  for (const rows of tables) {
    const column = urlColumn(rows);
    // Metadata.csv is a list of "name,value" lines without addresses.
    if (column < 0) issue ??= rows.find((r) => /^issue$/i.test(String(r[0]).trim()))?.[1]?.trim() || null;
    else if (!urls) urls = [...new Set(rows.map((r) => String(r[column] ?? '').trim()).filter(isUrl))];
  }
  if (!urls) throw new ExportFileError('NO_URLS', 'No page addresses found in this file. In Search Console, open one reason (for example "Not found (404)") and use Export there: the export of the overview only lists the reasons.');
  if (urls.length > MAX_ROWS) throw new ExportFileError('TOO_MANY_ROWS', `The file lists more than ${MAX_ROWS.toLocaleString('en-US')} pages.`);
  return { urls, issue: issue?.slice(0, 200) ?? null };
}
