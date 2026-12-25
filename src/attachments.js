import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compose, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pipeToResponse, responseClosed } from './http-stream.js';
import { setInterval, clearInterval } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { Router } from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import sharp from 'sharp';
import yauzl from 'yauzl';
import { Attachment, Audit, ClientRequest, Content, Job, SavedTender, SiteSettings, Tender } from './db.js';
import { auditPayload, csrf, objectId, permit } from './security.js';
import { guard } from './traffic.js';
const clean = (value, limit = 120) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
import { attachmentBytes, siteDefaults } from './site-settings.js';
import { workspaceError } from './workspace-data.js';
import { allowsLegacyMedia, cloudMediaEnabled, cleanupCloudMedia, discardCloudMedia, openCloudMedia, openCloudImageVariant, queueCloudMedia, retainCloudMedia, stageCloudMedia } from './media.js';

const mb = 1024 * 1024;
const batchLimit = 5;
const bucketName = 'tenderFiles';
const bucket = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName });
const staging = () => mongoose.connection.collection('attachmentUploads');
const uploads = multer.diskStorage({
  destination: (_req, _file, callback) => callback(null, tmpdir()),
  filename: (req, _file, callback) => {
    const name = 'golden-tender-' + randomUUID();
    req.attachmentTempPaths.add(join(tmpdir(), name));
    callback(null, name);
  },
});
async function removeTemp(path) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try { await unlink(path); return; }
    catch (error) {
      if (error.code === 'ENOENT') return;
      if (['EPERM', 'EBUSY', 'EACCES'].includes(error.code) && attempt < 3) await delay(100 * (attempt + 1));
      else { console.error('Attachment temporary file cleanup failed', error.code); return; }
    }
  }
}
function parseUpload(field, multiple, { fieldSize = 6000 } = {}) {
  return (req, res, next) => {
    const limit = attachmentBytes(res.locals.site);
    req.attachmentTempPaths = new Set();
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      for (const path of req.attachmentTempPaths) void removeTemp(path);
    };
    res.once('finish', cleanup);
    res.once('close', cleanup);
    req.setTimeout(120_000);
    const intake = multer({ storage: uploads, limits: {
      files: multiple ? batchLimit : 1, fields: 50, fieldSize, fileSize: limit + 1, parts: 56,
    } });
    const parser = multiple ? intake.array(field, batchLimit) : intake.single(field);
    parser(req, res, error => {
      if (!error) { req.setTimeout(0); return next(); }
      if (!(error instanceof multer.MulterError)) return next(error);
      return feedback(res, `Upload ${multiple ? 'up to ' + batchLimit + ' files' : 'one file'} at a time, each up to ${res.locals.site.attachmentSizeLabel}. Check your selection and try again.`);
    });
  };
}
export const tenderUploads = (req, res, next) => req.is('multipart/form-data') ? parseUpload('files', true)(req, res, next) : next();
export const contentUploads = (req, res, next) => req.is('multipart/form-data') ? parseUpload('files', true, { fieldSize: 65_536 })(req, res, next) : next();
export const aboutMediaUpload = (req, res, next) => req.is('multipart/form-data') ? parseUpload('file', false, { fieldSize: 16_384 })(req, res, next) : next();
export const paymentProofUpload = (req, res, next) => req.is('multipart/form-data') ? parseUpload('paymentProof', false, { fieldSize: 16_384 })(req, res, next) : next();
export const attachmentFields = 'label filename mediaType size scan released';
export function formatAttachmentSize(size) {
  if (!Number.isFinite(size)) return '';
  if (size >= 1024 * mb) return (size / (1024 * mb)).toFixed(1) + ' GB';
  if (size >= mb) return (size / mb).toFixed(1) + ' MB';
  return Math.max(1, Math.ceil(size / 1024)) + ' KB';
}
const unavailable = (res) => res.status(404).page('message', { title: 'Document unavailable', message: 'The requested document is unavailable.' });
const feedback = (res, message, status = 422) => res.status(status).page('message', { title: 'Document action unavailable', message });
const route = '/tenders/:id/documents';
const listUrl = (id) => `/admin/tenders/${id}#documents`;
const flags = ['scan', 'scan-release', 'release', 'withdraw', 'remove'];
const documentTypes = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
const imageTypes = { jpg: 'jpeg', jpeg: 'jpeg', png: 'png', webp: 'webp' };
const videoTypes = { mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' };

async function validVideo(extension, file) {
  const handle = await open(file.path, 'r');
  try {
    const head = Buffer.alloc(Math.min(16, file.size));
    await handle.read(head, 0, head.length, 0);
    if (extension === 'webm') return head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
    return head.length >= 8 && head.subarray(4, 8).toString('ascii') === 'ftyp';
  } finally { await handle.close(); }
}

function wordArchive(path) {
  return new Promise(resolve => yauzl.open(path, { lazyEntries: true, strictFileNames: true }, (error, zip) => {
    if (error) return resolve(false);
    const names = new Set();
    const stop = () => { zip.close(); resolve(false); };
    if (zip.entryCount > 4096) return stop();
    zip.on('error', stop);
    zip.on('entry', entry => {
      names.add(entry.fileName);
      zip.readEntry();
    });
    zip.on('end', () => resolve(names.has('[Content_Types].xml') && names.has('word/document.xml')));
    zip.readEntry();
  }));
}
async function validDocument(extension, file) {
  if (extension === 'docx') return wordArchive(file.path);
  const handle = await open(file.path, 'r');
  try {
    const head = Buffer.alloc(Math.min(8, file.size));
    await handle.read(head, 0, head.length, 0);
    if (extension === 'doc') return head.equals(Buffer.from('d0cf11e0a1b11ae1', 'hex'));
    if (extension !== 'pdf' || head.subarray(0, 5).toString('ascii') !== '%PDF-') return false;
    const tail = Buffer.alloc(Math.min(1024, file.size));
    await handle.read(tail, 0, tail.length, file.size - tail.length);
    return tail.includes('%%EOF');
  } finally { await handle.close(); }
}
export function uploadError(message, status = 422) {
  return Object.assign(workspaceError(status, message), { attachmentError: true });
}

async function stageFile(path, filename, size, mediaType, purpose = 'tenders') {
  if (cloudMediaEnabled()) {
    const resourceType = mediaType.startsWith('image/') ? 'image' : mediaType.startsWith('video/') ? 'video' : 'raw';
    try { return await stageCloudMedia(createReadStream(path), { filename, size, resourceType, purpose }); }
    catch (error) { throw uploadError(error.publicMessage || 'Cloudinary could not store the file. Try again.', error.status || 503); }
  }
  if (!allowsLegacyMedia()) throw uploadError('Cloudinary media storage is not configured on the server.', 503);
  const storageId = new mongoose.Types.ObjectId();
  await staging().insertOne({ _id: storageId, touchedAt: new Date() });
  const upload = bucket().openUploadStreamWithId(storageId, filename);
  const hash = createHash('sha256');
  const stream = new Transform({ transform(chunk, _encoding, callback) { hash.update(chunk); callback(null, chunk); } });
  const heartbeat = setInterval(() => staging().updateOne({ _id: storageId }, { $set: { touchedAt: new Date() } })
    .catch(() => console.error('Attachment staging heartbeat failed')), 10 * 60_000);
  heartbeat.unref();
  try {
    await pipeline(createReadStream(path), stream, upload);
    return { storageId, checksum: hash.digest('hex') };
  } catch (error) {
    await discardAttachments([{ storageId }]);
    throw error;
  } finally { clearInterval(heartbeat); }
}

export async function discardAttachments(files = []) {
  await discardCloudMedia(files.map(file => file.mediaAsset));
  for (const { storageId } of files) {
    if (!storageId) continue;
    try {
      if (await Attachment.exists({ storageId }) || await Content.exists({ 'media.storageId': storageId }) || await ClientRequest.exists({ 'paymentProof.storageId': storageId })) continue;
      // Delete chunks even when an interrupted GridFS upload never created its files document.
      await mongoose.connection.collection(bucketName + '.chunks').deleteMany({ files_id: storageId });
      await mongoose.connection.collection(bucketName + '.files').deleteOne({ _id: storageId });
      await staging().deleteOne({ _id: storageId });
    } catch (error) { console.error('Attachment storage cleanup failed', error.code || error.name); }
  }
}

export async function cleanupAbandonedUploads() {
  const stale = staging().find({ touchedAt: { $lt: new Date(Date.now() - 24 * 60 * 60_000) } }, { projection: { _id: 1 } });
  for await (const { _id } of stale) await discardAttachments([{ storageId: _id }]);
  await cleanupCloudMedia();
}

export async function removeAttachmentData(filter, session) {
  const result = await Attachment.findOneAndDelete(filter, { session }).select('storageId mediaAsset').lean();
  if (result?.storageId) await staging().updateOne({ _id: result.storageId }, { $set: { touchedAt: new Date() } }, { upsert: true, session });
  if (result?.mediaAsset) await queueCloudMedia([result.mediaAsset], session);
  return result;
}

async function prepareFile(file, label, purpose = 'tenders', { allowVideo = false } = {}) {
    const dot = file.originalname.lastIndexOf('.');
    const extension = dot > 0 ? file.originalname.slice(dot + 1).toLowerCase() : '';
    const basename = clean(file.originalname.slice(0, dot).replace(/\p{Cc}/gu, ''), 150) || 'tender-file';
    const filename = basename + '.' + extension;
    let path = file.path;
    let normalized = '';
    let mediaType = documentTypes[extension];
    let scan = 'quarantined';
    if (Object.hasOwn(imageTypes, extension)) {
      try {
        const image = sharp(path, { limitInputPixels: 12_000_000, failOn: 'error' });
        const info = await image.metadata();
        if (info.format !== imageTypes[extension] || (info.pages || 1) > 1) throw new Error('Invalid image');
        normalized = path + '.normalized';
        await image.rotate().toFormat(imageTypes[extension]).toFile(normalized);
        path = normalized;
        mediaType = 'image/' + imageTypes[extension];
        scan = 'clean';
      } catch {
        if (normalized) await removeTemp(normalized);
        throw uploadError('Choose a valid static JPG, PNG or WebP photo.');
      }
    } else if (allowVideo && Object.hasOwn(videoTypes, extension)) {
      if (!await validVideo(extension, file)) throw uploadError('Choose a valid MP4, WebM or MOV video file.');
      mediaType = videoTypes[extension];
      scan = 'clean';
    } else if (!Object.hasOwn(documentTypes, extension) || !await validDocument(extension, file)) {
      throw uploadError(allowVideo ? 'Choose a valid JPG, PNG, WebP, MP4, WebM or MOV file.' : 'Choose a valid PDF, DOC, DOCX, JPG, PNG or WebP file.');
    }
    try {
      const size = (await stat(path)).size;
      const stored = await stageFile(path, filename, size, mediaType, purpose);
      return { label: label || clean(filename, 140), filename, mediaType, size, uploadSize: file.size, scan, ...stored };
    } finally { if (normalized) await removeTemp(normalized); }
}

export async function prepareAttachments(files = [], label = '', { purpose = 'tenders', allowVideo = false } = {}) {
  const prepared = [];
  try {
    for (const file of files) prepared.push(await prepareFile(file, label, purpose, { allowVideo }));
    return prepared;
  } catch (error) {
    await discardAttachments(prepared);
    throw error;
  } finally {
    for (const file of files) await removeTemp(file.path);
  }
}

export async function commitContentMediaStaging(files = [], session) {
  if (!files.length) return;
  await retainCloudMedia(files.map(file => file.mediaAsset), session);
  const stagedIds = files.map(file => file.storageId).filter(Boolean);
  if (stagedIds.length) await staging().deleteMany({ _id: { $in: stagedIds } }, { session });
}

export async function preparePaymentImage(file) {
  if (!file) return null;
  const prepared = await prepareAttachments([file], 'Payment proof', { purpose: 'payments' });
  const item = prepared[0];
  if (!item?.mediaType?.startsWith('image/')) {
    await discardAttachments(prepared);
    throw uploadError('Upload a valid payment screenshot or camera photo (JPG, PNG or WebP).');
  }
  return item;
}

export async function purgeContentMediaFiles(mediaItems = [], session) {
  if (!mediaItems.length) return;
  const storageIds = mediaItems.map((doc) => doc.storageId).filter(Boolean);
  if (storageIds.length) {
    await staging().bulkWrite(storageIds.map((id) => ({
      updateOne: { filter: { _id: id }, update: { $set: { touchedAt: new Date() } }, upsert: true },
    })), { session });
  }
  await queueCloudMedia(mediaItems.map((doc) => doc.mediaAsset), session);
}

export async function purgeTenderData(tenderIds, session) {
  if (!tenderIds.length) return [];
  const attachments = await Attachment.find({ tender: { $in: tenderIds } }, 'storageId mediaAsset').session(session).lean();
  const storageIds = attachments.map((doc) => doc.storageId).filter(Boolean);
  if (storageIds.length) {
    await staging().bulkWrite(storageIds.map((id) => ({
      updateOne: { filter: { _id: id }, update: { $set: { touchedAt: new Date() } }, upsert: true },
    })), { session });
  }
  await queueCloudMedia(attachments.map(doc => doc.mediaAsset), session);
  await Promise.all([
    Attachment.deleteMany({ tender: { $in: tenderIds } }, { session }),
    SavedTender.deleteMany({ tender: { $in: tenderIds } }, { session }),
    Job.deleteMany({ tender: { $in: tenderIds } }, { session }),
  ]);
  return attachments;
}

export async function saveAttachments(actor, tender, files, session) {
  if (!files.length) return;
  // Serialize uploads for this tender so simultaneous saves respect the same file count.
  const locked = await Tender.updateOne({ _id: tender }, { $inc: { attachmentRevision: 1 } }, { session, timestamps: false });
  if (!locked.matchedCount) throw uploadError('The tender is unavailable.', 404);
  const settings = await SiteSettings.findById('site', 'attachmentLimit attachmentMaxMb').session(session).lean();
  const countLimit = settings?.attachmentLimit ?? siteDefaults.attachmentLimit;
  const maxSize = attachmentBytes(settings);
  if (files.some(file => Math.max(file.size, file.uploadSize) > maxSize)) {
    throw uploadError('A file exceeds the current per-file upload limit.');
  }
  const count = await Attachment.countDocuments({ tender }).session(session);
  if (count + files.length > countLimit) throw uploadError(`This tender allows up to ${countLimit} attached files. Remove a file or reduce the selection.`);
  const checksums = files.map(file => file.checksum);
  if (new Set(checksums).size !== checksums.length || await Attachment.exists({ tender, checksum: { $in: checksums } }).session(session)) {
    throw uploadError('This file is already attached to the tender.', 409);
  }
  await retainCloudMedia(files.map(file => file.mediaAsset), session);
  const records = await Attachment.insertMany(files.map(file => ({
    tender, uploader: actor, label: file.label, filename: file.filename, mediaType: file.mediaType,
    size: file.size, storageId: file.storageId, mediaAsset: file.mediaAsset, checksum: file.checksum, scan: file.scan, released: file.scan === 'clean',
  })), { session });
  await Audit.insertMany(records.map(record => ({
    actor, action: 'attachment.uploaded', target: String(record._id), detail: String(tender),
  })), { session });
  const stagedIds = files.map(file => file.storageId).filter(Boolean);
  if (stagedIds.length) await staging().deleteMany({ _id: { $in: stagedIds } }, { session });
}

export async function attachmentStream(file) {
  if (file.mediaAsset) {
    try { return await openCloudMedia(file.mediaAsset); }
    catch (error) { if (!file.storageId && !file.bytes) throw error; }
  }
  return legacyAttachmentStream(file);
}

export const legacyAttachmentStream = file => file.storageId ? bucket().openDownloadStream(file.storageId) : Readable.from([file.bytes]);

async function scanFile(executable, file) {
  const stream = await attachmentStream(file);
  const child = spawn(executable, ['--no-summary', '--alert-exceeds-max=yes', '--max-filesize=2048M', '--max-scansize=2048M', '-'],
    { shell: false, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  let errOutput = '';
  child.stderr?.on('data', (chunk) => { if (errOutput.length < 2048) errOutput += chunk.toString('utf8'); });
  const timeout = setTimeout(() => child.kill(), 180_000);
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  try {
    const [code, complete] = await Promise.all([exit, pipeline(stream, child.stdin).then(() => true, () => false)]);
    if (code === 1) return 'blocked';
    if (code === 0 && complete) return 'clean';
    const detail = errOutput.replace(/\s+/g, ' ').trim().slice(0, 200);
    throw new Error(`ClamAV exited ${code}${detail ? `: ${detail}` : ' or did not receive complete file'}`);
  } finally { clearTimeout(timeout); }
}

async function runDefenderScan(executable, path) {
  const child = spawn(executable, ['-Scan', '-ScanType', '3', '-File', path, '-DisableRemediation'], {
    shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const capture = (chunk) => { if (output.length < 4096) output += chunk.toString('utf8'); };
  child.stdout?.on('data', capture);
  child.stderr?.on('data', capture);
  const timeout = setTimeout(() => child.kill(), 180_000);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    return { code, output: output.replace(/\s+/g, ' ').trim() };
  } finally { clearTimeout(timeout); }
}

async function scanWithDefender(executable, file) {
  const extension = (file.filename || 'document.pdf').split('.').pop().toLowerCase();
  const safeExtension = ['pdf', 'doc', 'docx'].includes(extension) ? extension : 'bin';
  const path = join(tmpdir(), 'golden-tender-scan-' + randomUUID() + '.' + safeExtension);
  try {
    await pipeline(await attachmentStream(file), createWriteStream(path, { flags: 'wx' }));
    for (let attempt = 0; attempt < 2; attempt++) {
      const { code, output } = await runDefenderScan(executable, path);
      if (code === 0) return 'clean';
      if (code === 2 && /found threats?|\bthreat\b/i.test(output)) return 'blocked';
      if (attempt === 0 && /0x80070020|sharing|locked|busy/i.test(output)) {
        await delay(300);
        continue;
      }
      const summary = output.slice(0, 240);
      throw new Error(`Defender exited ${code}${summary ? `: ${summary}` : ''}`);
    }
  } finally { await removeTemp(path); }
}

async function scanDocument(config, file) {
  return config.scannerKind === 'defender' ? scanWithDefender(config.scanner, file) : scanFile(config.scanner, file);
}

export async function scanPendingAttachments(config, limit = 5) {
  if (!config.scanner) return { scanned: 0, released: 0, failed: 0 };
  const counts = { scanned: 0, released: 0, failed: 0 };
  const filter = { scan: 'quarantined', $or: [{ scanAttemptedAt: null }, { scanAttemptedAt: { $lt: new Date(Date.now() - 2 * 60_000) } }] };
  if (config.scannerKind !== 'defender') filter.size = { $lte: 2 * 1024 * mb };
  for (let i = 0; i < limit; i++) {
    const file = await Attachment.findOneAndUpdate(filter, { $set: { scanAttemptedAt: new Date() } }, { sort: { createdAt: 1 }, returnDocument: 'after' }).select('+bytes');
    if (!file) break;
    try {
      const scan = await scanDocument(config, file);
      const updated = await recordChange(file.uploader, file.tender, 'scan-release', async session => {
        const result = await Attachment.updateOne({ _id: file._id, scan: 'quarantined' }, {
          $set: { scan, scannedAt: new Date(), released: scan === 'clean' },
        }, { session });
        return result.matchedCount && file._id;
      });
      if (updated) {
        counts.scanned++;
        if (scan === 'clean') counts.released++;
      }
    } catch (error) {
      counts.failed++;
      console.error('Attachment scan did not complete', error.code || error.publicMessage || error.message || error.name);
    }
  }
  return counts;
}

export async function runAttachmentScanner(config, signal) {
  if (!config.scanner) return;
  while (!signal.aborted) {
    await scanPendingAttachments(config).catch(error => console.error('Attachment scanning failed', error.code || error.name));
    if (signal.aborted) break;
    await new Promise(resolve => {
      const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
      const timer = setTimeout(finish, 30_000);
      signal.addEventListener('abort', finish, { once: true });
    });
  }
}

async function recordChange(actor, tender, action, mutation, request) {
  return mongoose.connection.transaction(async (session) => {
    const result = await mutation(session);
    if (result) await Audit.create([auditPayload(request, request?.user || { _id: actor }, `attachment.${action}`, result._id || result, tender)], { session });
    return result;
  });
}
export async function sendContentImageVariant(res, file, width, isPublic) {
  const tag = `"image-${file._id}-${width}-v1"`;
  res.set('ETag', tag).set('Cache-Control', isPublic ? 'public, max-age=86400' : 'private, no-store')
    .set('X-Content-Type-Options', 'nosniff').type('webp');
  if (res.req.fresh) return res.status(304).end();
  if (res.req.method === 'HEAD') return res.end();
  let stream;
  try {
    if (file.mediaAsset) {
      try { stream = await openCloudImageVariant(file.mediaAsset, width); } catch { /* Resize locally if the CDN cannot transform it. */ }
    }
    if (!stream) stream = compose(await attachmentStream(file), sharp({ limitInputPixels: 40000000 })
      .rotate().resize({ width, withoutEnlargement: true }).webp({ quality: 78 }));
  } catch {
    if (responseClosed(res)) return;
    return feedback(res, 'Image storage is temporarily unavailable. Please try again.', 503);
  }
  if (responseClosed(res)) { stream.destroy(); return; }
  return pipeToResponse(stream, res);
}

export async function sendContentMedia(res, file, { inline = false } = {}) {
  const streamed = Boolean(file.mediaAsset || file.storageId);
  let stream;
  if (streamed && res.req.method !== 'HEAD') {
    try { stream = await attachmentStream(file); }
    catch { if (responseClosed(res)) return; return feedback(res, 'Media storage is temporarily unavailable. Please try again.', 503); }
  }
  if (responseClosed(res)) { stream?.destroy(); return; }
  if (inline) {
    res.type(file.mediaType || 'application/octet-stream')
      .set('Content-Disposition', `inline; filename="${(file.filename || 'file').replace(/[^a-zA-Z0-9._-]/g, '_')}"`)
      .set('X-Content-Type-Options', 'nosniff')
      .set('Cache-Control', 'public, max-age=3600');
  } else {
    res.attachment(file.filename || `page-document-${file._id}.pdf`).type(file.mediaType || 'application/pdf')
      .set('Content-Security-Policy', "sandbox; default-src 'none'");
  }
  if (!streamed) return res.send(file.bytes);
  res.set('Content-Length', String(file.size));
  if (res.req.method === 'HEAD') return res.end();
  res.req.setTimeout(0);
  return pipeToResponse(stream, res);
}

export async function sendAttachment(res, attachment) {
  const streamed = Boolean(attachment.mediaAsset || attachment.storageId);
  let stream;
  if (streamed && res.req.method !== 'HEAD') {
    try { stream = await attachmentStream(attachment); }
    catch { if (responseClosed(res)) return; return feedback(res, 'Media storage is temporarily unavailable. Please try again.', 503); }
  }
  if (responseClosed(res)) { stream?.destroy(); return; }
  res.attachment(attachment.filename || `tender-document-${attachment._id}.pdf`).type(attachment.mediaType || 'application/pdf')
    .set('Content-Security-Policy', "sandbox; default-src 'none'");
  if (!streamed) return res.send(attachment.bytes);
  res.set('Content-Length', String(attachment.size));
  if (res.req.method === 'HEAD') return res.end();
  res.req.setTimeout(0);
  return pipeToResponse(stream, res);
}

export function attachmentRouter(config) {
  const router = Router();
  const access = permit('tenders');
  router.param('attachment', (_req, res, next, id) => objectId(id) ? next() : unavailable(res));
  router.param('id', (_req, res, next, id) => objectId(id) ? next() : unavailable(res));
  router.use(route, access, async (req, res, next) => {
    if (!await Tender.exists({ _id: req.params.id })) return unavailable(res);
    next();
  });
  router.post(route, access, guard('UPLOAD'), parseUpload('file', false), csrf, async (req, res) => {
    const tender = req.params.id;
    const label = clean(req.body.label, 140);
    if (!req.file) return feedback(res, 'Choose a file to attach.');
    let files = [];
    try {
      files = await prepareAttachments([req.file], label);
      await mongoose.connection.transaction(session => saveAttachments(req.user._id, tender, files, session));
    } catch (error) {
      if (error.attachmentError) return feedback(res, error.publicMessage, error.status);
      if (error.code !== 11000) throw error;
      return feedback(res, 'This file is already attached to the tender.', 409);
    } finally { await discardAttachments(files); }
    res.redirect(303, listUrl(tender));
  });
  router.get(route + '/:attachment', access, async (req, res) => {
    const attachment = await Attachment.findOne({ _id: req.params.attachment, tender: req.params.id, scan: 'clean' }).select('+bytes');
    return attachment ? sendAttachment(res, attachment) : unavailable(res);
  });
  router.post(route + '/:attachment', access, guard('UPLOAD'), async (req, res) => {
    const { id: tender, attachment } = req.params;
    const action = clean(req.body.action);
    if (!flags.includes(action)) return feedback(res, 'Choose a supported document action.');
    const filter = { _id: attachment, tender };
    if (action === 'remove') {
      const removed = await recordChange(req.user._id, tender, 'removed', session => removeAttachmentData(filter, session), req);
      if (removed) await discardAttachments([removed]);
      return removed ? res.redirect(303, listUrl(tender)) : unavailable(res);
    }
    let values = { released: action === 'release' };
    if (action === 'scan' || action === 'scan-release') {
      if (!config.scanner) return feedback(res, 'A scanner is required. This document remains in quarantine.', 503);
      filter.scan = 'quarantined';
      const file = await Attachment.findOne(filter).select('+bytes');
      if (!file) return unavailable(res);
      if (config.scannerKind !== 'defender' && file.size > 2 * 1024 * mb) return feedback(res, 'This file exceeds the document scanner’s 2 GB capacity and remains private.', 422);
      try {
        req.setTimeout(0);
        const scan = await scanDocument(config, file);
        values = { scan, scannedAt: new Date(), released: scan === 'clean' && action === 'scan-release' };
      } catch (error) {
        console.error('Manual attachment scan did not complete', error.code || error.publicMessage || error.message || error.name);
        return feedback(res, 'The scanner did not complete. This document remains in quarantine.', 503);
      }
    } else filter.scan = 'clean';
    const updated = await recordChange(req.user._id, tender, action, async (session) => {
      const result = await Attachment.updateOne(filter, { $set: values }, { session });
      return result.matchedCount && attachment;
    }, req);
    if (!updated) return unavailable(res);
    res.redirect(303, listUrl(tender));
  });
  return router;
}
