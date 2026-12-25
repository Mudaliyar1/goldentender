import { createReadStream } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { parse } from 'csv-parse';
import { Parser } from 'saxen';
import yauzl from 'yauzl';

const bad = message => Object.assign(new Error(message), { publicMessage: message, status: 422 });
const localName = name => name.split(':').at(-1);
const openZip = path => new Promise((resolve, reject) => yauzl.open(path, { lazyEntries: true, autoClose: false, strictFileNames: true },
  (error, zip) => error ? reject(error) : resolve(zip)));
const entryStream = (zip, entry) => new Promise((resolve, reject) => zip.openReadStream(entry, (error, stream) => error ? reject(error) : resolve(stream)));
function boundedXmlWriter(parser) {
  let length = 0;
  return text => {
    for (const char of text) {
      if (char === '<' || char === '>') length = 0;
      else if (++length > 65536) throw bad('The workbook contains an oversized XML token.');
    }
    parser.write(text);
  };
}
function streamingParser() {
  const parser = new Parser();
  const on = parser.on.bind(parser);
  let depth = 0;
  // saxen keeps one listener per event; wrap the caller's handlers.
  parser.on = (name, handler) => on(name, (...args) => {
    if (name === 'openTag' && ++depth > 128) throw bad('The workbook XML is nested too deeply.');
    if (name === 'closeTag') depth--;
    return handler(...args);
  });
  return parser;
}

async function entriesFor(zip, maxExpanded) {
  const entries = new Map();
  await new Promise((resolve, reject) => {
    let total = 0;
    zip.on('error', reject);
    zip.on('end', resolve);
    zip.on('entry', entry => {
      total += entry.uncompressedSize;
      if (entries.size >= 2000 || total > maxExpanded || entry.isEncrypted() ||
        /(?:externalLinks|vbaProject|embeddings)/i.test(entry.fileName) || entries.has(entry.fileName)) {
        reject(bad('The workbook exceeds expansion limits or contains unsupported content.'));
        return;
      }
      entries.set(entry.fileName, entry);
      zip.readEntry();
    });
    zip.readEntry();
  });
  return entries;
}

async function xmlChunks(zip, entry, configure, consume) {
  if (!entry) throw bad('The workbook is missing a required worksheet part.');
  const parser = streamingParser();
  parser.on('error', () => { throw bad('The workbook contains invalid XML.'); });
  parser.on('attention', () => { throw bad('Document declarations are not supported in workbooks.'); });
  configure(parser);
  const decoder = new StringDecoder('utf8');
  const write = boundedXmlWriter(parser);
  for await (const chunk of await entryStream(zip, entry)) {
    write(decoder.write(chunk));
    await consume();
  }
  write(decoder.end());
  parser.end();
  await consume();
}

async function smallXml(zip, entry) {
  if (!entry || entry.uncompressedSize > 1024 * 1024) throw bad('Invalid workbook metadata.');
  const chunks = [];
  for await (const chunk of await entryStream(zip, entry)) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}
function tags(xml, wanted) {
  const found = [];
  const parser = new Parser();
  parser.on('openTag', (name, attrs) => { if (localName(name) === wanted) found.push(attrs()); });
  parser.on('attention', () => { throw bad('Document declarations are not supported in workbooks.'); });
  parser.parse(xml);
  return found;
}
function columnIndex(ref) {
  const match = /^([A-Z]{1,3})[1-9]\d*$/i.exec(ref || '');
  if (!match) throw bad('Invalid worksheet cell address.');
  let n = 0;
  for (const ch of match[1].toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
  if (n > 256) throw bad('The worksheet has too many columns.');
  return n - 1;
}

// Keep typical shared-string tables in memory for zero-syscall reads; spill to disk for huge workbooks.
async function spoolStrings(zip, entry, dir) {
  if (!entry) return null;
  const maxMemoryBytes = 16 * 1024 * 1024;
  const maxMemoryItems = 200_000;
  const maxCacheItems = 32_768;
  let memory = [];
  let memoryBytes = 0;
  let data, index;
  let inItem = false, inText = false, value = '', pending = [], offset = 0, count = 0;
  const openDisk = async () => {
    if (data) return;
    data = await open(join(dir, 'strings'), 'w+');
    index = await open(join(dir, 'index'), 'w+');
    if (memory.length) {
      pending = memory.concat(pending);
      memory = null;
    }
  };
  const flush = async () => {
    if (!pending.length) return;
    if (memory) {
      let addedBytes = 0;
      for (const str of pending) addedBytes += str.length * 2;
      if (memory.length + pending.length <= maxMemoryItems && memoryBytes + addedBytes <= maxMemoryBytes) {
        for (const str of pending) memory.push(str);
        memoryBytes += addedBytes;
        count += pending.length;
        pending = [];
        return;
      }
      await openDisk();
    }
    const blocks = [], records = [];
    const startOffset = offset, startCount = count;
    for (const str of pending) {
      const bytes = Buffer.from(str);
      const record = Buffer.alloc(12);
      record.writeBigUInt64LE(BigInt(offset)); record.writeUInt32LE(bytes.length, 8);
      blocks.push(bytes); records.push(record);
      offset += bytes.length; count++;
    }
    const block = Buffer.concat(blocks), offsets = Buffer.concat(records);
    if (block.length) await data.write(block, 0, block.length, startOffset);
    await index.write(offsets, 0, offsets.length, startCount * 12);
    pending = [];
  };
  try {
    await xmlChunks(zip, entry, parser => {
      parser.on('openTag', name => {
        if (localName(name) === 'si') { inItem = true; value = ''; }
        if (inItem && localName(name) === 't') inText = true;
      });
      parser.on('text', (str, decode) => { if (inText) { value += decode(str); if (value.length > 32768) throw bad('A cell exceeds the supported text length.'); } });
      parser.on('closeTag', name => {
        if (localName(name) === 't') inText = false;
        if (localName(name) === 'si') { pending.push(value); inItem = false; }
      });
    }, flush);
    if (memory) {
      const list = memory;
      return {
        get(i) {
          if (!Number.isSafeInteger(i) || i < 0 || i >= list.length) throw bad('Invalid shared string reference.');
          return list[i];
        },
        async close() {},
      };
    }
    const cache = new Map();
    return {
      async get(i) {
        if (!Number.isSafeInteger(i) || i < 0 || i >= count) throw bad('Invalid shared string reference.');
        if (cache.has(i)) {
          const hit = cache.get(i);
          cache.delete(i);
          cache.set(i, hit);
          return hit;
        }
        const record = Buffer.alloc(12);
        await index.read(record, 0, 12, i * 12);
        const bytes = Buffer.alloc(record.readUInt32LE(8));
        await data.read(bytes, 0, bytes.length, Number(record.readBigUInt64LE()));
        const str = bytes.toString('utf8');
        if (cache.size >= maxCacheItems) cache.delete(cache.keys().next().value);
        cache.set(i, str);
        return str;
      },
      async close() { await Promise.all([data?.close(), index?.close()]); },
    };
  } catch (error) { await Promise.all([data?.close(), index?.close()]); throw error; }
}

export async function* workbookRows(path, maxMb) {
  const dir = await mkdtemp(join(tmpdir(), 'golden-import-'));
  let zip, strings;
  try {
    zip = await openZip(path);
    const entries = await entriesFor(zip, Math.min(8 * 1024 ** 3, Math.max(64 * 1024 ** 2, maxMb * 1024 ** 2 * 16)));
    const workbook = await smallXml(zip, entries.get('xl/workbook.xml'));
    const first = tags(workbook, 'sheet')[0];
    const rels = tags(await smallXml(zip, entries.get('xl/_rels/workbook.xml.rels')), 'Relationship');
    const rel = rels.find(item => item.Id === first?.['r:id']);
    if (!rel || rel.TargetMode === 'External' || !rel.Target) throw bad('The workbook has no supported worksheet.');
    const target = rel.Target.startsWith('/') ? rel.Target.slice(1) : 'xl/' + rel.Target;
    if (target.includes('..') || !/^xl\/worksheets\/[^/]+\.xml$/.test(target)) throw bad('Invalid worksheet path.');
    strings = await spoolStrings(zip, entries.get('xl/sharedStrings.xml'), dir);
    let row, cell, capture = false, ready = [];
    const parser = streamingParser();
    parser.on('error', () => { throw bad('The worksheet contains invalid XML.'); });
    parser.on('attention', () => { throw bad('Document declarations are not supported in workbooks.'); });
    parser.on('openTag', (raw, attrs) => {
      const name = localName(raw);
      if (name === 'row') row = [];
      if (name === 'c' && row) { const a = attrs(); cell = { index: columnIndex(a.r), type: a.t, text: '' }; }
      if (cell && (name === 'v' || name === 't')) capture = true;
    });
    parser.on('text', (str, decode) => {
      if (capture && cell) { cell.text += decode(str); if (cell.text.length > 32768) throw bad('A cell exceeds the supported text length.'); }
    });
    parser.on('closeTag', raw => {
      const name = localName(raw);
      if (name === 'v' || name === 't') capture = false;
      if (name === 'c' && cell && row) { row[cell.index] = cell; cell = null; }
      if (name === 'row' && row) { ready.push(row); row = null; }
    });
    const resolveRow = async cells => {
      const values = [];
      for (let i = 0; i < cells.length; i++) {
        const c = cells[i];
        if (!c) continue;
        if (c.type === 's') {
          if (!strings) throw bad('Missing shared strings.');
          values[i] = await strings.get(Number(c.text));
        } else values[i] = c.text;
      }
      return values;
    };
    const decoder = new StringDecoder('utf8');
    const write = boundedXmlWriter(parser);
    const stream = await entryStream(zip, entries.get(target) || (() => { throw bad('Missing worksheet.'); })());
    for await (const chunk of stream) {
      write(decoder.write(chunk));
      for (const cells of ready) yield await resolveRow(cells);
      ready = [];
    }
    write(decoder.end()); parser.end();
    for (const cells of ready) yield await resolveRow(cells);
  } finally {
    if (strings) await strings.close();
    if (zip) zip.close();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function* csvRows(path) {
  const input = createReadStream(path);
  const parser = parse({ bom: true, skip_empty_lines: true, max_record_size: 32768 });
  let quoted = false, bytes = 0, fields = 1;
  const guard = new Transform({ transform(chunk, _encoding, callback) {
    for (const byte of chunk) {
      if (++bytes > 1024 * 1024) return callback(bad('A CSV row exceeds the supported size.'));
      if (byte === 34) quoted = !quoted;
      else if (!quoted && byte === 44 && ++fields > 256) return callback(bad('The CSV has too many columns.'));
      else if (!quoted && (byte === 10 || byte === 13)) { bytes = 0; fields = 1; }
    }
    callback(null, chunk);
  } });
  input.on('error', error => guard.destroy(error));
  guard.on('error', error => parser.destroy(error));
  input.pipe(guard).pipe(parser);
  try {
    for await (const row of parser) {
      if (row.some(value => value.includes('\0'))) throw bad('Upload a UTF-8 CSV file.');
      yield row;
    }
  } finally { input.destroy(); guard.destroy(); parser.destroy(); }
}
