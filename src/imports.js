import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import mongoose from 'mongoose';
import { parse } from 'csv-parse/sync';
import yauzl from 'yauzl';
import { Audit, ImportRun, Tender } from './db.js';
import { categoryCatalog, taxonomyErrors } from './categories.js';
import { taxonomyLock } from './workspace-data.js';
import { parseTender, tenderInputs } from './tenders.js';
import { allocateTenderReference, createPublicSlug, refreshTenderReference } from './tender-references.js';

export const maxUpload = 512 * 1024;
export const maxRows = 100;
const headers = Object.keys(tenderInputs);
const validHeader = new Set(headers);
export const importTemplate = headers.join(',') + '\r\n';
const invalid = (message) => Object.assign(new Error(message), { status: 422, publicMessage: message });
const archiveLimit = 8 * 1024 * 1024;

async function checkWorkbook(buffer) {
  await new Promise((resolve, reject) => yauzl.fromBuffer(buffer, { lazyEntries: true, strictFileNames: true }, (error, zip) => {
    if (error) return reject(invalid('The XLSX file could not be opened.'));
    let total = 0;
    let contentType = false;
    const timer = setTimeout(() => {
      zip.close();
      reject(invalid('The workbook took too long to inspect.'));
    }, 2000);
    zip.on('error', () => { clearTimeout(timer); reject(invalid('The XLSX archive is invalid.')); });
    zip.on('entry', (entry) => {
      contentType ||= entry.fileName === '[Content_Types].xml';
      total += entry.uncompressedSize;
      if (zip.entryCount > 100 || total > archiveLimit || /(?:externalLinks|vbaProject|embeddings)/i.test(entry.fileName) || entry.isEncrypted()) {
        clearTimeout(timer);
        zip.close();
        return reject(invalid('The workbook has unsupported content or exceeds expansion limits.'));
      }
      zip.readEntry();
    });
    zip.on('end', () => {
      clearTimeout(timer);
      if (!contentType) return reject(invalid('Expected an XLSX workbook.'));
      resolve();
    });
    zip.readEntry();
  }));
}

function cellText(value) {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (['number', 'boolean', 'string'].includes(typeof value)) return String(value);
  throw invalid('The workbook contains an unsupported cell type.');
}
async function readWorkbook(buffer) {
  await checkWorkbook(buffer);
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./spreadsheet-worker.js', import.meta.url), {
      workerData: buffer, resourceLimits: { maxOldGenerationSizeMb: 96 },
    });
    const timeout = setTimeout(() => {
      void worker.terminate();
      reject(invalid('The workbook exceeded the processing time limit.'));
    }, 4000);
    worker.once('message', ({ rows, failed }) => failed ? reject(invalid('The workbook could not be read.')) : resolve(rows));
    worker.once('error', reject);
    worker.once('exit', () => {
      clearTimeout(timeout);
      reject(invalid('The workbook could not be read.'));
    });
  });
}
export async function readImport(name, buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > maxUpload) throw invalid('Upload a file of up to 512 KB.');
  let sheet;
  try {
    if (/\.csv$/i.test(name)) {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      if (text.includes('\0')) throw invalid('Upload a UTF-8 CSV file.');
      sheet = parse(text, { bom: true, skip_empty_lines: true, max_record_size: 32_768, to: maxRows + 2 });
    } else if (/\.xlsx$/i.test(name)) {
      sheet = await readWorkbook(buffer);
    } else throw invalid('Upload a CSV or XLSX file.');
  } catch (error) {
    if (error.publicMessage) throw error;
    throw invalid('The file could not be read. Use the import template and check the file format.');
  }
  if (sheet.length < 2 || sheet.length > maxRows + 1) throw invalid(`Include 1 to ${maxRows} data rows.`);
  const [titles, ...rows] = sheet;
  const columns = titles.map((name) => cellText(name).trim());
  if (new Set(columns).size !== columns.length || columns.some((name) => !validHeader.has(name))
    || ['title', 'source', 'authority', 'officialUrl'].some((field) => !columns.includes(field))) {
    throw invalid('Use the supplied column names and include title, source, authority, and officialUrl.');
  }
  return rows.map((cells, index) => {
    const raw = Object.fromEntries(columns.map((column, i) => [column, cellText(cells[i])]));
    const correctionFields = [...columns];
    for (const [field, related] of [['reference', 'referenceKey'], ['noticeDate', 'noticeDay'], ['closingDate', 'closingDay']]) {
      if (columns.includes(field)) correctionFields.push(related);
    }
    return { number: index + 2, correctionFields, ...parseTender(raw) };
  });
}

function duplicateQuery(data) {
  if (!data.referenceKey) return { title: data.title, authority: data.authority };
  return { $or: [{ referenceKey: data.referenceKey }, { title: data.title, authority: data.authority }] };
}

export async function previewImport(actor, file) {
  if (!file) throw invalid('Choose a file to import.');
  const checksum = createHash('sha256').update(file.buffer).digest('hex');
  const existing = await ImportRun.findOne({ actor, checksum }).lean();
  if (existing) return existing;
  const rows = await readImport(file.originalname, file.buffer);
  const categories = await categoryCatalog();
  const seen = new Set();
  for (const row of rows) {
    const { data, errors } = row;
    if (Object.keys(errors).length) { row.outcome = 'rejected'; continue; }
    const identity = data.referenceKey ? JSON.stringify([data.source, data.referenceKey]) : JSON.stringify([data.title, data.authority]);
    if (seen.has(identity)) { row.outcome = 'rejected'; row.errors.reference = 'Repeated identity within this file.'; continue; }
    seen.add(identity);
    const exact = data.referenceKey && await Tender.findOne({ source: data.source, referenceKey: data.referenceKey },
      '_id updatedAt deletedAt category subcategory').lean();
    const possible = !exact && await Tender.findOne(duplicateQuery(data), '_id').lean();
    if (exact?.deletedAt) {
      row.outcome = 'review';
      row.errors.reference = 'This reference belongs to a tender in Trash. Restore it before applying a correction.';
      continue;
    }
    const proposed = exact ? {
      category: row.correctionFields.includes('category') ? data.category : exact.category,
      subcategory: row.correctionFields.includes('subcategory') ? data.subcategory : exact.subcategory,
    } : data;
    Object.assign(errors, taxonomyErrors(proposed, categories, exact || {}));
    row.outcome = Object.keys(errors).length ? 'rejected' : exact ? 'correction' : possible ? 'review' : 'new';
    row.match = exact || possible || undefined;
  }
  await ImportRun.updateOne({ actor, checksum }, {
    $setOnInsert: { actor, checksum, name: file.originalname.slice(0, 200), rows, status: 'preview' },
  }, { upsert: true }).catch((error) => { if (error.code !== 11000) throw error; });
  return ImportRun.findOne({ actor, checksum }).lean();
}

export async function commitImport(id, actor, decisions) {
  return mongoose.connection.transaction(async (session) => {
    await taxonomyLock(session);
    const run = await ImportRun.findOne({ _id: id, actor }).session(session).lean();
    if (!run || run.status === 'complete') return run;
    const categories = await categoryCatalog(session);
    for (const row of run.rows) {
      const { data } = row;
      if (row.outcome === 'new') {
        Object.assign(row.errors, taxonomyErrors(data, categories));
        if (Object.keys(row.errors).length) { row.outcome = 'rejected'; continue; }
        if (await Tender.exists(duplicateQuery(data)).session(session)) {
          row.outcome = 'review';
          row.errors.reference = 'A possible match appeared after the preview. Review it in the tender register.';
          continue;
        }
        const assigned = await allocateTenderReference(session);
        const [created] = await Tender.create([{ ...data, ...assigned, slug: createPublicSlug(data.title, data.reference, assigned) }], { session });
        row.outcome = 'created';
        row.tender = created._id;
      } else if (row.outcome === 'correction' && decisions.has(row.number)) {
        const corrected = Object.fromEntries(row.correctionFields.map((field) => [field, data[field]]));
        const current = await Tender.findOne({ _id: row.match._id, deletedAt: null, updatedAt: row.match.updatedAt },
          'category subcategory reference publicReference createdAt').session(session).lean();
        if (current) Object.assign(row.errors, taxonomyErrors({ ...current, ...corrected }, categories, current));
        if (Object.keys(row.errors).length) { row.outcome = 'rejected'; continue; }
        const update = {
          $set: corrected, $push: { amendments: { note: `Source correction from import row ${row.number}.`, at: new Date() } },
        };
        if (current && Object.hasOwn(corrected, 'reference')) {
          await refreshTenderReference(update, current, corrected.reference, session);
        }
        const result = await Tender.updateOne({ _id: row.match._id, deletedAt: null, updatedAt: row.match.updatedAt }, update, { session });
        row.outcome = result.modifiedCount ? 'updated' : 'review';
        row.tender = row.match._id;
        if (!result.modifiedCount) row.errors.reference = 'This tender changed since preview. Review the correction manually.';
      } else if (row.outcome === 'correction') row.outcome = 'skipped';
    }
    await ImportRun.updateOne({ _id: id, actor, status: 'preview' }, { $set: { rows: run.rows, status: 'complete' } }, { session });
    await Audit.create([{ actor, action: 'import.complete', target: String(id), detail: `${run.rows.length} rows` }], { session });
    return run;
  });
}
