import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import mongoose from 'mongoose';
import { parse } from 'csv-parse/sync';
import yauzl from 'yauzl';
import { Audit, ImportRow, ImportRun, Tender } from './db.js';
import { queueIndexNowTenders } from './indexnow.js';
import { invalidateSeoCache } from './seo.js';
import { deptCatalog, deptErrors, ensureDepts } from './depts.js';
import { auditPayload } from './security.js';
import { taxonomyLock } from './workspace-data.js';
import { activeWindow, formatDateTimeInput, localDay, parseTender, tenderInputs } from './tenders.js';
import { buildCsv, buildXlsx } from './workbook.js';
import { allocateTenderReference, createPublicSlug, refreshTenderReference } from './tender-references.js';

export const maxUpload = 2 * 1024 * 1024;
export const maxRows = 1000;
const headers = Object.keys(tenderInputs);
const validHeader = new Set(headers);
const requiredHeaders = new Set(['title', 'authority']);
const columnMeta = {
  title: { format: 'Text (1–240 chars)', example: 'Upgradation of Water Supply Pipeline' },
  reference: { format: 'Text (optional internal ref)', example: 'PWD/WSP/2026/104' },
  authority: { format: 'Text (1–240 chars)', example: 'Public Works Department, Maharashtra' },
  department: { format: 'Dept name (existing or new; new depts are added to Depts)', example: 'GeM' },
  type: { format: 'Optional text', example: 'Open Tender' },
  category: { format: 'Text (manual or existing)', example: 'Civil Works' },
  subcategory: { format: 'Text (manual or existing)', example: 'Water Supply' },
  state: { format: 'State name', example: 'Maharashtra' },
  city: { format: 'City or district', example: 'Pune' },
  summary: { format: 'Text (up to 5,000 chars)', example: 'Supply, laying and testing of DI pipes.' },
  duration: { format: 'Text (optional)', example: '12 months' },
  noticeDate: { format: 'YYYY-MM-DD or YYYY-MM-DDTHH:mm (IST)', example: '2026-12-20T10:00' },
  closingDate: { format: 'YYYY-MM-DD or YYYY-MM-DDTHH:mm (IST)', example: '2027-01-15T17:00' },
  value: { format: 'Number in INR (up to 2 decimals)', example: '2500000.00' },
  status: { format: 'open | closed | cancelled | awarded | unknown', example: 'open' },
  visibility: { format: 'public | restricted', example: 'public' },
};
export const importColumns = headers.map((key) => ({
  key, label: tenderInputs[key], required: requiredHeaders.has(key), ...columnMeta[key],
}));
export function templateRows(sampleDept = '') {
  const sample = headers.map((key) => key === 'department' && sampleDept ? sampleDept : columnMeta[key]?.example || '');
  return [headers, sample];
}
export const importTemplate = buildCsv(templateRows());
const invalid = (message) => Object.assign(new Error(message), { status: 422, publicMessage: message });
const archiveLimit = 16 * 1024 * 1024;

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
  if (value instanceof Date) {
    const iso = value.toISOString();
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.slice(0, 16);
  }
  if (['number', 'boolean', 'string'].includes(typeof value)) return String(value);
  throw invalid('The workbook contains an unsupported cell type.');
}
async function readWorkbook(buffer) {
  await checkWorkbook(buffer);
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./spreadsheet-worker.js', import.meta.url), {
      workerData: buffer, resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    const timeout = setTimeout(() => {
      void worker.terminate();
      reject(invalid('The workbook exceeded the processing time limit.'));
    }, 12_000);
    worker.once('message', ({ rows, failed }) => failed ? reject(invalid('The workbook could not be read.')) : resolve(rows));
    worker.once('error', reject);
    worker.once('exit', () => {
      clearTimeout(timeout);
      reject(invalid('The workbook could not be read.'));
    });
  });
}
export async function readImport(name, buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > maxUpload) throw invalid('Upload a file of up to 2 MB.');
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
    || ['title', 'authority'].some((field) => !columns.includes(field))) {
    throw invalid('Use the supplied column names and include title and authority.');
  }
  return rows.map((cells, index) => {
    const raw = Object.fromEntries(columns.map((column, i) => [column, cellText(cells[i])]));
    const correctionFields = [...columns];
    for (const [field, related] of [['reference', 'referenceKey'], ['noticeDate', 'noticeDay'], ['closingDate', 'closingDay']]) {
      if (columns.includes(field)) correctionFields.push(related);
    }
    return { number: index + 1, correctionFields, ...parseTender(raw) };
  });
}

export function duplicateQuery(data) {
  if (!data.referenceKey) return { title: data.title, authority: data.authority };
  return { $or: [{ referenceKey: data.referenceKey }, { title: data.title, authority: data.authority }] };
}

export async function migrateImportIndexes() {
  await ImportRow.collection.updateMany({ errors: { $exists: true } }, { $rename: { errors: 'validationIssues' } });
  await ImportRow.createIndexes();
  await Tender.collection.createIndex({ title: 1, authority: 1 }, { name: 'import_title_authority' });
  const indexes = await ImportRun.collection.indexes().catch((error) => {
    if (error.code === 26) return [];
    throw error;
  });
  for (const index of indexes) {
    if (index.unique && index.key?.actor && index.key?.checksum && !index.partialFilterExpression) {
      await ImportRun.collection.dropIndex(index.name).catch((error) => { if (error.code !== 27) throw error; });
    }
  }
  await ImportRun.createIndexes();
}

async function createFreshPreview(actor, checksum, name, rows) {
  try {
    return (await ImportRun.create({ actor, checksum, name, rows, status: 'preview' })).toObject();
  } catch (error) {
    if (error.code !== 11000) throw error;
    const existingPreview = await ImportRun.findOne({ actor, checksum, status: 'preview' }).lean();
    if (existingPreview) return existingPreview;
    // Drop legacy unique { actor, checksum } index so completed files can be re-imported after deletion.
    await migrateImportIndexes();
    return (await ImportRun.create({ actor, checksum, name, rows, status: 'preview' })).toObject();
  }
}

export async function previewImport(actor, file) {
  if (!file) throw invalid('Choose a file to import.');
  const checksum = createHash('sha256').update(file.buffer).digest('hex');
  const rows = await readImport(file.originalname, file.buffer);
  const depts = await deptCatalog();
  const deptsByLower = new Map(depts.map((entry) => [entry.name.toLowerCase(), entry.name]));
  const seen = new Set();
  for (const row of rows) {
    const { data, errors } = row;
    if (Object.keys(errors).length) { row.outcome = 'rejected'; continue; }
    if (data.department && deptsByLower.has(data.department.toLowerCase())) {
      data.department = deptsByLower.get(data.department.toLowerCase());
    }
    const identity = data.referenceKey ? JSON.stringify([data.authority, data.referenceKey]) : JSON.stringify([data.title, data.authority]);
    if (seen.has(identity)) { row.outcome = 'rejected'; row.errors.reference = 'Repeated identity within this file.'; continue; }
    seen.add(identity);
    const exact = data.referenceKey && await Tender.findOne({ authority: data.authority, referenceKey: data.referenceKey },
      '_id updatedAt department').lean();
    const possible = !exact && await Tender.findOne(duplicateQuery(data), '_id').lean();
    const proposed = exact ? {
      department: row.correctionFields.includes('department') ? data.department : exact.department,
    } : data;
    Object.assign(errors, deptErrors(proposed));
    row.outcome = Object.keys(errors).length ? 'rejected' : exact ? 'correction' : possible ? 'review' : 'new';
    row.match = exact || possible || undefined;
  }
  const safeName = file.originalname.slice(0, 200);
  const existingPreview = await ImportRun.findOneAndUpdate(
    { actor, checksum, status: 'preview' },
    { $set: { name: safeName, rows } },
    { returnDocument: 'after' },
  ).lean();
  if (existingPreview) return existingPreview;
  return createFreshPreview(actor, checksum, safeName, rows);
}

export async function exportTenderRows() {
  const records = await Tender.find(activeWindow(), headers.join(' ')).sort({ updatedAt: -1, _id: -1 }).limit(maxRows).lean();
  return [
    headers,
    ...records.map((record) => headers.map((field) => {
      if (field === 'value') return record.value?.minor != null ? (record.value.minor / 100).toFixed(2) : '';
      if (field === 'noticeDate' || field === 'closingDate') {
        const val = record[field];
        if (!val) return '';
        return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val) ? val : formatDateTimeInput(val);
      }
      return record[field] ?? '';
    })),
  ];
}

export async function buildTemplateFile(format, sampleDept = '') {
  const rows = templateRows(sampleDept);
  return format === 'xlsx' ? buildXlsx(rows) : buildCsv(rows);
}

export async function buildExportFile(format) {
  const rows = await exportTenderRows();
  return format === 'xlsx' ? buildXlsx(rows) : buildCsv(rows);
}

export async function commitImport(id, actor, decisions, { publish = false, applyAllCorrections = false, request } = {}) {
  const result = await mongoose.connection.transaction(async (session) => {
    await taxonomyLock(session);
    const run = await ImportRun.findOne({ _id: id, actor }).session(session).lean();
    if (!run || run.status === 'complete') return run;
    const deptCandidates = [];
    for (const row of run.rows) {
      if (row.outcome === 'new' && row.data?.department) deptCandidates.push(row.data.department);
      else if (row.outcome === 'correction' && (applyAllCorrections || decisions.has(row.number))
        && row.correctionFields.includes('department') && row.data?.department) {
        deptCandidates.push(row.data.department);
      }
    }
    const deptsByLower = await ensureDepts(deptCandidates, session);
    const now = new Date();
    const todayIst = localDay(now.toISOString());
    const changedTenders = [];
    for (const row of run.rows) {
      row.errors ||= {};
      const { data } = row;
      if (row.outcome === 'new') {
        Object.assign(row.errors, deptErrors(data));
        if (Object.keys(row.errors).length) { row.outcome = 'rejected'; continue; }
        if (data.department) data.department = deptsByLower.get(data.department.toLowerCase()) || data.department;
        if (await Tender.exists(duplicateQuery(data)).session(session)) {
          row.outcome = 'review';
          row.errors.reference = 'A possible match appeared after the preview. Review it in the tender register.';
          continue;
        }
        const assigned = await allocateTenderReference(session);
        const noticeDate = data.noticeDate || now.toISOString();
        const noticeDay = data.noticeDay || todayIst;
        const publicationFields = publish ? { publication: 'published', publishedAt: now } : {};
        const [created] = await Tender.create([{
          ...data, ...assigned, noticeDate, noticeDay, ...publicationFields,
          slug: createPublicSlug(data.title, data.reference, assigned),
        }], { session });
        row.outcome = 'created';
        row.tender = created._id;
        changedTenders.push(created._id);
      } else if (row.outcome === 'correction' && (applyAllCorrections || decisions.has(row.number))) {
        const corrected = Object.fromEntries(row.correctionFields.map((field) => [field, data[field]]));
        if (corrected.department) corrected.department = deptsByLower.get(corrected.department.toLowerCase()) || corrected.department;
        const current = await Tender.findOne({ _id: row.match._id, updatedAt: row.match.updatedAt },
          'department reference publicReference createdAt').session(session).lean();
        if (current) Object.assign(row.errors, deptErrors({ ...current, ...corrected }));
        if (Object.keys(row.errors).length) { row.outcome = 'rejected'; continue; }
        const update = {
          $set: corrected, $push: { amendments: { note: `Source correction from import row ${row.number}.`, at: new Date() } },
        };
        if (current && Object.hasOwn(corrected, 'reference')) {
          await refreshTenderReference(update, current, corrected.reference, session);
        }
        const result = await Tender.updateOne({ _id: row.match._id, updatedAt: row.match.updatedAt }, update, { session });
        row.outcome = result.modifiedCount ? 'updated' : 'review';
        row.tender = row.match._id;
        if (result.modifiedCount) changedTenders.push(row.tender);
        if (!result.modifiedCount) row.errors.reference = 'This tender changed since preview. Review the correction manually.';
      } else if (row.outcome === 'correction') row.outcome = 'skipped';
    }
    if (changedTenders.length) await queueIndexNowTenders({ _id: { $in: changedTenders } }, session);
    await ImportRun.updateOne({ _id: id, actor, status: 'preview' }, { $set: { rows: run.rows, status: 'complete' } }, { session });
    await Audit.create([auditPayload(request, request?.user || { _id: actor }, 'import.complete', id, `${run.rows.length} rows`)], { session });
    return run;
  });
  if (result) invalidateSeoCache();
  return result;
}
