import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { setInterval, clearInterval } from 'node:timers';
import mongoose from 'mongoose';
import multer from 'multer';
import { Audit, ImportRow, ImportRun, Tender } from './db.js';
import { queueIndexNowTenders } from './indexnow.js';
import { invalidateSeoCache } from './seo.js';
import { deptCatalog, deptErrors } from './depts.js';
import { duplicateQuery, importColumns } from './imports.js';
import { auditPayload, requestClientIp } from './security.js';
import { csvRows, workbookRows } from './streaming-sheet.js';
import { allocateTenderReference, createPublicSlug, refreshTenderReference } from './tender-references.js';
import { localDay, parseTender } from './tenders.js';
import { taxonomyLock } from './workspace-data.js';

const bucket = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'tenderImportFiles' });
const removeFile = id => id ? bucket().delete(id).catch(() => {}) : Promise.resolve();
const issue = message => Object.assign(new Error(message), { publicMessage: message, status: 422 });
const batchSize = 100;
const leaseMs = 120000;
const columns = new Set(importColumns.map(c => c.key));
const hash = value => createHash('sha256').update(value).digest('hex');

// Stream multipart data straight to GridFS; the web process never buffers the workbook.
const storage = {
  _handleFile(_req, file, callback) {
    const id = new mongoose.Types.ObjectId();
    const stream = bucket().openUploadStreamWithId(id, 'tender-import');
    pipeline(file.stream, stream).then(() => callback(null, { id, size: stream.length }), async error => {
      await removeFile(id); callback(error);
    });
  },
  _removeFile(_req, file, callback) { removeFile(file.id).then(() => callback(null)); },
};
export function importUpload(req, res, next) {
  const limit = res.locals.site.importMaxMb * 1024 ** 2;
  multer({ storage, limits: { fileSize: limit, files: 1, fields: 1, parts: 3 },
    fileFilter(_req, file, cb) {
      if (!/\.(xlsx|csv)$/i.test(file.originalname)) return cb(issue('Upload an XLSX or CSV file.'));
      cb(null, true);
    },
  }).single('file')(req, res, error => {
    if (req.file) res.once('finish', () => { if (!req.file.committed) void removeFile(req.file.id); });
    next(error);
  });
}

export async function queueImport(actor, file, settings, request = null) {
  if (!file) throw issue('Choose a file to import.');
  const actorIp = requestClientIp(request);
  const actorUserAgent = typeof request?.get === 'function' ? String(request.get('user-agent') || '').slice(0, 240) : '';
  const run = await ImportRun.create({ actor, actorIp, actorUserAgent, checksum: randomUUID(), name: file.originalname.slice(0, 200),
    fileId: file.id, format: /\.xlsx$/i.test(file.originalname) ? 'xlsx' : 'csv', streaming: true, status: 'queued',
    rowLimit: settings.importMaxRows, maxMb: settings.importMaxMb, processedRows: 0 });
  file.committed = true;
  return run;
}

function normalizeRow(cells, headers, number) {
  const raw = Object.fromEntries(headers.map((key, i) => {
    let value = String(cells[i] ?? '');
    // Excel stores dates as day serials. Only interpret the two date columns.
    if (['noticeDate', 'closingDate'].includes(key) && /^\d{1,7}(?:\.\d+)?$/.test(value)) {
      const serial = Number(value);
      if (serial >= 1 && serial < 2958466) {
        const date = new Date(Date.UTC(1899, 11, 30) + Math.round(serial * 86400000)).toISOString();
        value = Number.isInteger(serial) ? date.slice(0, 10) : date.slice(0, 16);
      }
    }
    return [key, value];
  }));
  const correctionFields = [...headers];
  for (const [field, related] of [['reference', 'referenceKey'], ['noticeDate', 'noticeDay'], ['closingDate', 'closingDay']]) {
    if (headers.includes(field)) correctionFields.push(related);
  }
  return { number, correctionFields, ...parseTender(raw) };
}

async function classify(run, rows, depts) {
  const identities = rows.map(({ data }) => hash(JSON.stringify(data.referenceKey
    ? [data.authority, data.referenceKey] : [data.title, data.authority])));
  const previous = new Set((await ImportRow.find({ run: run._id, identity: { $in: identities } }, 'identity').lean()).map(r => r.identity));
  for (let i = 0; i < rows.length; i += 8) {
    await Promise.all(rows.slice(i, i + 8).map(async (row, j) => {
      const { data, errors } = row;
      if (Object.keys(errors).length) { row.outcome = 'rejected'; return; }
      const identity = identities[i + j];
      if (previous.has(identity)) { row.outcome = 'rejected'; errors.reference = 'Repeated identity within this file.'; return; }
      previous.add(identity); row.identity = identity;
      if (data.department) data.department = depts.get(data.department.toLowerCase()) || data.department;
      Object.assign(errors, deptErrors(data));
      if (Object.keys(errors).length) { row.outcome = 'rejected'; return; }
      const exact = data.referenceKey && await Tender.findOne({ authority: data.authority, referenceKey: data.referenceKey }, '_id updatedAt department').lean();
      const possible = !exact && await Tender.findOne(duplicateQuery(data), '_id').lean();
      row.outcome = exact ? 'correction' : possible ? 'review' : 'new';
      row.match = exact || possible || undefined;
    }));
  }
  await ImportRow.insertMany(rows.map(({ errors, ...row }) => ({ ...row, validationIssues: errors, run: run._id })));
}

async function preview(run, owner, signal) {
  const dir = await mkdtemp(join(tmpdir(), 'golden-upload-'));
  try {
    const path = join(dir, 'upload');
    await pipeline(bucket().openDownloadStream(run.fileId), createWriteStream(path), { signal });
    await ImportRow.deleteMany({ run: run._id });
    const depts = new Map((await deptCatalog()).map(d => [d.name.toLowerCase(), d.name]));
    const source = run.format === 'xlsx' ? workbookRows(path, run.maxMb || 1024) : csvRows(path);
    let headers, count = 0, corrections = 0, batch = [];
    const flush = async () => {
      if (!batch.length) return;
      signal.throwIfAborted();
      await classify(run, batch, depts);
      corrections += batch.filter(r => r.outcome === 'correction').length;
      const progress = await ImportRun.updateOne({ _id: run._id, leaseOwner: owner, status: 'processing' }, { $set: { processedRows: count, correctionCount: corrections, leaseUntil: new Date(Date.now() + leaseMs) } });
      if (!progress.matchedCount) throw issue('Import ownership was lost.');
      batch = [];
    };
    for await (const cells of source) {
      if (!cells.some(value => String(value ?? '').trim())) continue;
      if (!headers) {
        headers = cells.map(value => String(value ?? '').trim());
        if (new Set(headers).size !== headers.length || headers.some(c => !columns.has(c)) || !headers.includes('title') || !headers.includes('authority')) {
          throw issue('Use the supplied column names and include title and authority.');
        }
        continue;
      }
      if (++count > run.rowLimit) throw issue('The file exceeds the configured tender row limit.');
      batch.push(normalizeRow(cells, headers, count));
      if (batch.length >= batchSize) await flush();
    }
    await flush();
    if (!count) throw issue('Include at least one tender row.');
    const updated = await ImportRun.updateOne({ _id: run._id, leaseOwner: owner, status: 'processing' }, {
      $set: { status: 'preview', totalRows: count, processedRows: count, correctionCount: corrections },
      $unset: { leaseOwner: 1, leaseUntil: 1, fileId: 1, error: 1 },
    });
    if (!updated.matchedCount) throw issue('Import stopped.');
    await removeFile(run.fileId);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function commitBatch(run, owner, depts) {
  return mongoose.connection.transaction(async session => {
    // Fence each transaction against another worker claiming the same run.
    const fence = await ImportRun.updateOne({ _id: run._id, leaseOwner: owner, status: 'committing' },
      { $set: { leaseUntil: new Date(Date.now() + leaseMs) } }, { session });
    if (!fence.matchedCount) throw issue('Import ownership was lost.');
    const rows = await ImportRow.find({ run: run._id, processedAt: null }).sort({ number: 1 }).limit(25).session(session).lean();
    if (!rows.length) return 0;
    await taxonomyLock(session);
    const normalizeDept = data => {
      if (!data.department) return;
      const key = data.department.toLowerCase();
      if (!depts.has(key)) depts.set(key, data.department);
      data.department = depts.get(key);
    };
    const now = new Date(), today = localDay(now.toISOString());
    const operations = [];
    const changedTenders = [];
    let createdRows = 0, updatedRows = 0;
    for (const row of rows) {
      const data = row.data, errors = row.validationIssues || {};
      let outcome = row.outcome, tender;
      if (outcome === 'new') {
        Object.assign(errors, deptErrors(data));
        if (Object.keys(errors).length) outcome = 'rejected';
        else if (await Tender.exists(duplicateQuery(data)).session(session)) {
          outcome = 'review'; errors.reference = 'A possible match appeared after preview.';
        } else {
          normalizeDept(data);
          const assigned = await allocateTenderReference(session);
          const [created] = await Tender.create([{ ...data, ...assigned, noticeDate: data.noticeDate || now.toISOString(),
            noticeDay: data.noticeDay || today, ...(run.publish ? { publication: 'published', publishedAt: now } : {}),
            slug: createPublicSlug(data.title, data.reference, assigned) }], { session });
          outcome = 'created'; tender = created._id; createdRows++;
          changedTenders.push(tender);
        }
      } else if (outcome === 'correction' && (run.applyAllCorrections || row.selected)) {
        const corrected = Object.fromEntries(row.correctionFields.map(field => [field, data[field]]));
        normalizeDept(corrected);
        const current = await Tender.findOne({ _id: row.match._id, updatedAt: row.match.updatedAt },
          'department reference publicReference createdAt').session(session).lean();
        if (current) Object.assign(errors, deptErrors({ ...current, ...corrected }));
        if (Object.keys(errors).length) outcome = 'rejected';
        else {
          const update = { $set: corrected, $push: { amendments: { note: `Source correction from import row ${row.number}.`, at: now } } };
          if (current && Object.hasOwn(corrected, 'reference')) await refreshTenderReference(update, current, corrected.reference, session);
          const result = await Tender.updateOne({ _id: row.match._id, updatedAt: row.match.updatedAt }, update, { session });
          outcome = result.modifiedCount ? 'updated' : 'review'; tender = row.match._id;
          if (result.modifiedCount) { updatedRows++; changedTenders.push(tender); }
          if (!result.modifiedCount) errors.reference = 'This tender changed since preview.';
        }
      } else if (outcome === 'correction') outcome = 'skipped';
      operations.push({ updateOne: { filter: { _id: row._id }, update: { $set: { outcome, validationIssues: errors, ...(tender ? { tender } : {}), processedAt: now } } } });
    }
    if (changedTenders.length) await queueIndexNowTenders({ _id: { $in: changedTenders } }, session);
    await ImportRow.bulkWrite(operations, { session });
    await ImportRun.updateOne({ _id: run._id, leaseOwner: owner }, { $inc: { processedRows: rows.length, createdRows, updatedRows } }, { session });
    return rows.length;
  });
}

async function commit(run, owner, signal) {
  const depts = new Map((await deptCatalog()).map(d => [d.name.toLowerCase(), d.name]));
  while (true) {
    signal.throwIfAborted();
    if (!await commitBatch(run, owner, depts)) break;
  }
  invalidateSeoCache();
  await mongoose.connection.transaction(async session => {
    const done = await ImportRun.updateOne({ _id: run._id, leaseOwner: owner, status: 'committing' },
      { $set: { status: 'complete' }, $unset: { leaseOwner: 1, leaseUntil: 1, error: 1 } }, { session });
    if (!done.matchedCount) throw issue('Import stopped.');
    const storedRequest = run.actorIp || run.actorUserAgent
      ? { ip: run.actorIp || '', get: (name) => name.toLowerCase() === 'user-agent' ? (run.actorUserAgent || '') : '' }
      : null;
    await Audit.create([auditPayload(storedRequest, { _id: run.actor }, 'import.complete', run._id, `${run.totalRows} rows`)], { session });
  });
}

async function deleteRun(run, owner, signal) {
  while (true) {
    signal.throwIfAborted();
    const rows = await ImportRow.find({ run: run._id }, '_id').limit(500).lean();
    if (!rows.length) break;
    await ImportRow.deleteMany({ _id: { $in: rows.map(row => row._id) }, run: run._id });
    const renewed = await ImportRun.updateOne({ _id: run._id, leaseOwner: owner }, { $set: { leaseUntil: new Date(Date.now() + leaseMs) } });
    if (!renewed.matchedCount) return;
  }
  await removeFile(run.fileId);
  await ImportRun.deleteOne({ _id: run._id, leaseOwner: owner, status: 'deleting' });
}

export async function queueCommit(id, actor, selected, { publish, applyAllCorrections, request = null }) {
  const actorIp = requestClientIp(request);
  const actorUserAgent = typeof request?.get === 'function' ? String(request.get('user-agent') || '').slice(0, 240) : '';
  return mongoose.connection.transaction(async session => {
    const run = await ImportRun.findOneAndUpdate({ _id: id, actor, streaming: true, status: 'preview' }, {
      $set: {
        status: 'committing',
        processedRows: 0,
        createdRows: 0,
        updatedRows: 0,
        publish,
        applyAllCorrections,
        ...(actorIp ? { actorIp } : {}),
        ...(actorUserAgent ? { actorUserAgent } : {}),
      },
    }, { returnDocument: 'after', session }).lean();
    if (!run) return null;
    if (selected.length) await ImportRow.updateMany({ run: id, number: { $in: selected } }, { $set: { selected: true } }, { session });
    return run;
  });
}

async function finishCancellation(run, owner, signal) {
  // Keep committed rows and counts. Remove only the temporary preview data.
  while (!signal.aborted) {
    const rows = await ImportRow.find({ run: run._id }, '_id').limit(500).lean();
    if (!rows.length) break;
    await ImportRow.deleteMany({ run: run._id, _id: { $in: rows.map(row => row._id) } });
  }
  if (signal.aborted) return;
  await removeFile(run.fileId);
  await ImportRun.updateOne({ _id: run._id, leaseOwner: owner, status: 'cancelling' },
    { $set: { status: 'cancelled' }, $unset: { leaseOwner: 1, leaseUntil: 1, fileId: 1 } });
}

async function cleanCompletedRows(run, owner, signal) {
  while (!signal.aborted) {
    const rows = await ImportRow.find({ run: run._id }, '_id').limit(10000).lean();
    if (!rows.length) break;
    await ImportRow.deleteMany({ run: run._id, _id: { $in: rows.map(row => row._id) } });
    await ImportRun.updateOne({ _id: run._id, leaseOwner: owner, status: 'cleaning' },
      { $set: { leaseUntil: new Date(Date.now() + leaseMs) } });
  }
  if (!signal.aborted) await ImportRun.updateOne({ _id: run._id, leaseOwner: owner, status: 'cleaning' },
    { $set: { status: 'complete', rowsCleanedAt: new Date() }, $unset: { leaseOwner: 1, leaseUntil: 1 } });
}

export async function runImportWorker(signal) {
  while (!signal.aborted) {
    const owner = randomUUID();
    try {
      const now = new Date();
      const run = await ImportRun.findOneAndUpdate({
        streaming: true, status: { $in: ['queued', 'processing', 'committing', 'deleting', 'cancelling', 'cleaning'] },
        $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }],
      }, [{ $set: { leaseOwner: owner, leaseUntil: new Date(Date.now() + leaseMs),
        status: { $cond: [{ $eq: ['$status', 'queued'] }, 'processing', '$status'] } } }],
      { sort: { createdAt: 1 }, returnDocument: 'after', updatePipeline: true }).lean();
      if (run) {
        const heartbeat = setInterval(() => {
          void ImportRun.updateOne({ _id: run._id, leaseOwner: owner }, { $set: { leaseUntil: new Date(Date.now() + leaseMs) } }).catch(() => {});
        }, 30000).unref();
        try {
          if (run.status === 'cleaning') await cleanCompletedRows(run, owner, signal);
          else if (run.status === 'cancelling') await finishCancellation(run, owner, signal);
          else if (run.status === 'deleting') await deleteRun(run, owner, signal);
          else if (run.status === 'committing') await commit(run, owner, signal);
          else await preview(run, owner, signal);
        } catch (error) {
          if (run.status === 'cleaning') {
            await ImportRun.updateOne({ _id: run._id, leaseOwner: owner, status: 'cleaning' },
              { $unset: { leaseOwner: 1 }, $set: { leaseUntil: new Date(Date.now() + 30000) } });
            continue;
          }
          const cancelling = await ImportRun.updateOne({ _id: run._id, leaseOwner: owner, status: 'cancelling' },
            { $unset: { leaseOwner: 1, leaseUntil: 1 } });
          if (cancelling.matchedCount) continue;
          if (signal.aborted || run.status === 'deleting') {
            await ImportRun.updateOne({ _id: run._id, leaseOwner: owner }, { $unset: { leaseOwner: 1 },
              $set: { leaseUntil: new Date(Date.now() + (signal.aborted ? 0 : 30000)) } });
            continue;
          }
          const failed = await ImportRun.updateOne({ _id: run._id, leaseOwner: owner }, { $set: {
            status: 'failed', failedPhase: run.status === 'committing' ? 'commit' : 'preview',
            error: error.publicMessage || 'Import processing failed.',
          }, $unset: { leaseOwner: 1, leaseUntil: 1 } });
          if (failed.matchedCount && run.status !== 'committing') {
            await ImportRow.deleteMany({ run: run._id });
            await removeFile(run.fileId);
          }
          console.error('Tender import failed', error.code || error.name);
        } finally { clearInterval(heartbeat); }
        continue;
      }
    } catch (error) { console.error('Import worker failed', error.code || error.name); }
    await delay(1500, undefined, { signal }).catch(() => {});
  }
}
