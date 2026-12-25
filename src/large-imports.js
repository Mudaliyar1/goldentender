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
import { findExactMatch, findPossibleMatch, importColumns, prefetchTenderMatches } from './imports.js';
import { auditPayload, requestClientIp } from './security.js';
import { csvRows, workbookRows } from './streaming-sheet.js';
import { allocateTenderReferences, createPublicSlug, refreshTenderReference } from './tender-references.js';
import { localDay, parseTender } from './tenders.js';
import { taxonomyLock } from './workspace-data.js';

const bucket = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'tenderImportFiles' });
const removeFile = id => id ? bucket().delete(id).catch(() => {}) : Promise.resolve();
const issue = message => Object.assign(new Error(message), { publicMessage: message, status: 422 });
const previewBatchSize = 2000;
const commitBatchSize = 500;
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
  const candidates = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const { data, errors } = row;
    if (Object.keys(errors).length) { row.outcome = 'rejected'; continue; }
    const identity = identities[i];
    if (previous.has(identity)) { row.outcome = 'rejected'; errors.reference = 'Repeated identity within this file.'; continue; }
    previous.add(identity); row.identity = identity;
    if (data.department) data.department = depts.get(data.department.toLowerCase()) || data.department;
    Object.assign(errors, deptErrors(data));
    if (Object.keys(errors).length) { row.outcome = 'rejected'; continue; }
    candidates.push(row);
  }
  if (candidates.length) {
    const matches = await prefetchTenderMatches(candidates.map(r => r.data), { forPreview: true });
    for (const row of candidates) {
      const exact = findExactMatch(matches, row.data);
      const possible = !exact ? findPossibleMatch(matches, row.data) : null;
      row.outcome = exact ? 'correction' : possible ? 'review' : 'new';
      row.match = exact ? { _id: exact._id, updatedAt: exact.updatedAt } : possible ? { _id: possible._id } : undefined;
    }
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
      if (batch.length >= previewBatchSize) await flush();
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
    const rows = await ImportRow.find({ run: run._id, processedAt: null }).sort({ number: 1 }).limit(commitBatchSize).session(session).lean();
    if (!rows.length) return 0;
    await taxonomyLock(session);
    const normalizeDept = data => {
      if (!data.department) return;
      const key = data.department.toLowerCase();
      if (!depts.has(key)) depts.set(key, data.department);
      data.department = depts.get(key);
    };
    const now = new Date(), today = localDay(now.toISOString());
    const rowResults = new Map();
    const newCandidates = [];
    const correctionCandidates = [];
    for (const row of rows) {
      const errors = { ...(row.validationIssues || {}) };
      if (row.outcome === 'new') {
        Object.assign(errors, deptErrors(row.data));
        if (Object.keys(errors).length) rowResults.set(row._id, { outcome: 'rejected', errors });
        else newCandidates.push({ row, errors });
      } else if (row.outcome === 'correction' && (run.applyAllCorrections || row.selected)) {
        correctionCandidates.push({ row, errors });
      } else if (row.outcome === 'correction') {
        rowResults.set(row._id, { outcome: 'skipped', errors });
      } else {
        rowResults.set(row._id, { outcome: row.outcome, errors });
      }
    }
    const changedTenders = [];
    let createdRows = 0, updatedRows = 0;

    if (newCandidates.length) {
      const matches = await prefetchTenderMatches(newCandidates.map(({ row }) => row.data), { session });
      const seenNewRefKeys = new Set();
      const seenNewTitleAuth = new Set();
      const toCreate = [];
      for (const item of newCandidates) {
        const { row, errors } = item;
        const data = row.data;
        const taKey = `${data.title}\0${data.authority}`;
        if (findPossibleMatch(matches, data) || (data.referenceKey && seenNewRefKeys.has(data.referenceKey)) || seenNewTitleAuth.has(taKey)) {
          errors.reference = 'A possible match appeared after preview.';
          rowResults.set(row._id, { outcome: 'review', errors });
          continue;
        }
        if (data.referenceKey) seenNewRefKeys.add(data.referenceKey);
        seenNewTitleAuth.add(taKey);
        toCreate.push(item);
      }
      if (toCreate.length) {
        const assignedList = await allocateTenderReferences(toCreate.length, session, now);
        const publicationFields = run.publish ? { publication: 'published', publishedAt: now } : {};
        const newDocs = toCreate.map(({ row, errors }, idx) => {
          const data = row.data;
          normalizeDept(data);
          const assigned = assignedList[idx];
          const _id = new mongoose.Types.ObjectId();
          rowResults.set(row._id, { outcome: 'created', errors, tender: _id });
          changedTenders.push(_id);
          createdRows++;
          return {
            _id,
            ...data,
            ...assigned,
            noticeDate: data.noticeDate || now.toISOString(),
            noticeDay: data.noticeDay || today,
            ...publicationFields,
            slug: createPublicSlug(data.title, data.reference, assigned),
          };
        });
        await Tender.insertMany(newDocs, { session, ordered: true });
      }
    }

    if (correctionCandidates.length) {
      const correctionIds = correctionCandidates.map(({ row }) => row.match?._id).filter(Boolean);
      const currentDocs = correctionIds.length
        ? await Tender.find({ _id: { $in: correctionIds } }, 'department reference publicReference createdAt updatedAt').session(session).lean()
        : [];
      const currentById = new Map(currentDocs.map(doc => [String(doc._id), doc]));
      const tenderUpdateOps = [];
      for (const { row, errors } of correctionCandidates) {
        const corrected = Object.fromEntries(row.correctionFields.map(field => [field, row.data[field]]));
        normalizeDept(corrected);
        const existing = row.match?._id ? currentById.get(String(row.match._id)) : null;
        const expectedTime = row.match?.updatedAt ? new Date(row.match.updatedAt).getTime() : NaN;
        const current = existing && existing.updatedAt?.getTime() === expectedTime ? existing : null;
        if (current) Object.assign(errors, deptErrors({ ...current, ...corrected }));
        if (Object.keys(errors).length) {
          rowResults.set(row._id, { outcome: 'rejected', errors });
          continue;
        }
        const tender = row.match._id;
        if (!current) {
          errors.reference = 'This tender changed since preview.';
          rowResults.set(row._id, { outcome: 'review', errors, tender });
          continue;
        }
        const update = { $set: corrected, $push: { amendments: { note: `Source correction from import row ${row.number}.`, at: now } } };
        if (Object.hasOwn(corrected, 'reference')) await refreshTenderReference(update, current, corrected.reference, session);
        tenderUpdateOps.push({
          updateOne: { filter: { _id: row.match._id, updatedAt: row.match.updatedAt }, update },
        });
        rowResults.set(row._id, { outcome: 'updated', errors, tender });
        updatedRows++;
        changedTenders.push(tender);
      }
      if (tenderUpdateOps.length) {
        const bulkResult = await Tender.bulkWrite(tenderUpdateOps, { session, ordered: true });
        if (bulkResult.matchedCount !== tenderUpdateOps.length) {
          throw Object.assign(new Error('Concurrent tender modification detected during import.'), { status: 409 });
        }
      }
    }

    const operations = rows.map(row => {
      const { outcome, errors, tender } = rowResults.get(row._id);
      return {
        updateOne: {
          filter: { _id: row._id },
          update: { $set: { outcome, validationIssues: errors, ...(tender ? { tender } : {}), processedAt: now } },
        },
      };
    });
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
    await delay(500, undefined, { signal }).catch(() => {});
  }
}
