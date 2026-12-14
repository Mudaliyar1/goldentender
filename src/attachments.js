import { spawn } from 'node:child_process';
import { Router } from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import { Attachment, Audit, Tender } from './db.js';
import { csrf, digest, objectId, permit } from './security.js';
import { guard } from './traffic.js';
import { clean } from './tenders.js';

export const maxPdfSize = 2 * 1024 * 1024;
const intake = multer({ storage: multer.memoryStorage(), limits: { files: 1, fields: 2, fileSize: maxPdfSize, parts: 4 } });
const unavailable = (res) => res.status(404).page('message', { title: 'Document unavailable', message: 'The requested document is unavailable.' });
const feedback = (res, message, status = 422) => res.status(status).page('message', { title: 'Document action unavailable', message });
const route = '/tenders/:id/documents';
const listUrl = (id) => `/admin/tenders/${id}#documents`;
const flags = ['scan', 'release', 'withdraw'];

function isPdf(file) {
  const buffer = file?.buffer;
  return file?.mimetype === 'application/pdf' && /\.pdf$/i.test(file.originalname)
    && buffer?.subarray(0, 5).toString('ascii') === '%PDF-'
    && buffer.subarray(-1024).includes('%%EOF');
}
function scanPdf(executable, buffer) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['--no-summary', '-'], { shell: false, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('Scanner timed out.'));
    }, 20_000);
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timeout);
      if (code === 0 || code === 1) resolve(code === 0 ? 'clean' : 'blocked');
      else reject(new Error('Scanner failed.'));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(buffer);
  });
}

async function recordChange(actor, tender, action, mutation) {
  return mongoose.connection.transaction(async (session) => {
    const result = await mutation(session);
    if (result) await Audit.create([{ actor, action: `attachment.${action}`, target: String(result), detail: String(tender) }], { session });
    return result;
  });
}
export const sendPdf = (res, attachment) => res.attachment(`tender-document-${attachment._id}.pdf`).type('application/pdf')
  .set('Content-Security-Policy', "sandbox; default-src 'none'").send(attachment.bytes);

export function attachmentRouter(config) {
  const router = Router();
  const access = permit('tenders');
  router.param('attachment', (_req, res, next, id) => objectId(id) ? next() : unavailable(res));
  router.param('id', (_req, res, next, id) => objectId(id) ? next() : unavailable(res));
  router.use(route, access, async (req, res, next) => {
    if (!await Tender.exists({ _id: req.params.id, deletedAt: null })) return unavailable(res);
    next();
  });
  router.post(route, access, guard('UPLOAD'), intake.single('file'), csrf, async (req, res) => {
    const tender = req.params.id;
    const label = clean(req.body.label, 140);
    if (!label || !isPdf(req.file)) return feedback(res, 'Enter a label and upload a PDF of up to 2 MB.');
    if (!await Tender.exists({ _id: tender })) return unavailable(res);
    const file = req.file.buffer;
    const checksum = digest(file);
    try {
      await recordChange(req.user._id, tender, 'uploaded', async (session) => {
        const [attachment] = await Attachment.create([{ tender, label, checksum, bytes: file,
          size: file.length, uploader: req.user._id }], { session });
        return attachment._id;
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      return feedback(res, 'This file is already attached to the tender.', 409);
    }
    res.redirect(303, listUrl(tender));
  });
  router.get(route + '/:attachment', access, async (req, res) => {
    const attachment = await Attachment.findOne({ _id: req.params.attachment, tender: req.params.id, scan: 'clean' }).select('+bytes');
    return attachment ? sendPdf(res, attachment) : unavailable(res);
  });
  router.post(route + '/:attachment', access, guard('UPLOAD'), async (req, res) => {
    const { id: tender, attachment } = req.params;
    const action = clean(req.body.action);
    if (!flags.includes(action)) return feedback(res, 'Choose a supported document action.');
    const filter = { _id: attachment, tender };
    let values = { released: action === 'release' };
    if (action === 'scan') {
      if (!config.scanner) return feedback(res, 'A scanner is required. This document remains in quarantine.', 503);
      filter.scan = 'quarantined';
      const file = await Attachment.findOne(filter).select('+bytes');
      if (!file) return unavailable(res);
      try {
        values = { scan: await scanPdf(config.scanner, file.bytes), scannedAt: new Date(), released: false };
      } catch {
        return feedback(res, 'The scanner did not complete. This document remains in quarantine.', 503);
      }
    } else filter.scan = 'clean';
    const updated = await recordChange(req.user._id, tender, action, async (session) => {
      const result = await Attachment.updateOne(filter, { $set: values }, { session });
      return result.matchedCount && attachment;
    });
    if (!updated) return unavailable(res);
    res.redirect(303, listUrl(tender));
  });
  return router;
}
