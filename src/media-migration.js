import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import mongoose from 'mongoose';
import { Attachment, BrandingVersion, MediaAsset, SiteSettings } from './db.js';
import { discardAttachments, legacyAttachmentStream } from './attachments.js';
import { discardCloudMedia, mediaMatches, openCloudMedia, queueCloudMedia, retainCloudMedia, stageCloudMedia } from './media.js';

const attachmentLegacy = { $or: [{ storageId: { $type: 'objectId' } }, { bytes: { $type: 'binData' } }] };
const brandKinds = ['logo', 'wordmark'];
const brandingLegacy = { $or: brandKinds.map(kind => ({ [kind + 'Version']: { $type: 'string' }, [kind + 'Bytes']: { $type: 'binData' } })) };

export async function mediaInventory() {
  const [attachments, currentBrand, versions] = await Promise.all([
    Attachment.countDocuments(attachmentLegacy), SiteSettings.countDocuments(brandingLegacy), BrandingVersion.countDocuments(brandingLegacy),
  ]);
  return { attachments, currentBrand, brandingVersions: versions };
}

async function fingerprint(stream) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of stream) { hash.update(chunk); size += chunk.length; }
  return { checksum: hash.digest('hex'), size };
}
async function verifyMedia(id, expected) {
  const actual = await fingerprint(await openCloudMedia(id, expected.checksum));
  if (actual.checksum !== expected.checksum || actual.size !== expected.size) throw new Error('Cloudinary verification did not match the original file.');
}

async function migrateAttachment(record, purge, totals) {
  let assetId = record.mediaAsset;
  if (!assetId || !await MediaAsset.exists({ _id: assetId, state: 'ready' })) {
    const stored = record.storageId ? await mongoose.connection.db.collection('tenderFiles.files').findOne({ _id: record.storageId }, { projection: { length: 1 } }) : null;
    const size = record.storageId ? Number(stored?.length) : record.bytes?.length;
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Legacy attachment data unavailable.');
    const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'application/msword': 'doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx' }[record.mediaType] || 'pdf';
    const resourceType = record.mediaType?.startsWith('image/') ? 'image' : 'raw';
    const staged = await stageCloudMedia(legacyAttachmentStream(record), { filename: record.filename || `document.${extension}`, size, resourceType, purpose: 'tenders' });
    try {
      await verifyMedia(staged.mediaAsset, { checksum: staged.checksum, size });
      await mongoose.connection.transaction(async session => {
        await retainCloudMedia([staged.mediaAsset], session);
        const result = await Attachment.updateOne({ _id: record._id, updatedAt: record.updatedAt, mediaAsset: record.mediaAsset || null },
          { $set: { mediaAsset: staged.mediaAsset, size } }, { session });
        if (!result.matchedCount) throw new Error('Attachment changed during migration.');
        await queueCloudMedia([record.mediaAsset], session);
      });
      assetId = staged.mediaAsset;
      totals.copied++;
    } finally { await discardCloudMedia([staged.mediaAsset, record.mediaAsset]); }
  }
  if (!purge) return;
  const current = await Attachment.findById(record._id).select('+bytes');
  if (!current || String(current.mediaAsset) !== String(assetId) || (!current.storageId && !current.bytes)) return;
  const original = await fingerprint(legacyAttachmentStream(current));
  await verifyMedia(assetId, original);
  await mongoose.connection.transaction(async session => {
    const result = await Attachment.updateOne({ _id: current._id, updatedAt: current.updatedAt, mediaAsset: assetId },
      { $unset: { storageId: '', bytes: '' } }, { session });
    if (!result.matchedCount) throw new Error('Attachment changed during legacy cleanup.');
    if (current.storageId) await mongoose.connection.collection('attachmentUploads').updateOne({ _id: current.storageId }, { $set: { touchedAt: new Date() } }, { upsert: true, session });
  });
  await discardAttachments([{ storageId: current.storageId }]);
  totals.purged++;
}

async function migrateBrandImage(model, record, kind, purge, totals) {
  const versionField = kind + 'Version', bytesField = kind + 'Bytes', mediaField = kind + 'Media';
  const version = record[versionField], bytes = record[bytesField];
  if (!version || !bytes?.length) return;
  const checksum = createHash('sha256').update(bytes).digest('hex');
  if (checksum !== version) throw new Error('Legacy branding image checksum does not match.');
  let assetId = record[mediaField];
  if (!assetId || !await mediaMatches(assetId, checksum)) {
    // Branding versions often reference identical original images. Share the verified asset.
    const existing = await MediaAsset.findOne({ state: 'ready', resourceType: 'image', checksum }, '_id').lean();
    const staged = existing ? null : await stageCloudMedia(Readable.from([bytes]), { filename: kind + '.webp', size: bytes.length, resourceType: 'image', purpose: 'branding' });
    const nextId = staged?.mediaAsset || existing._id;
    try {
      await verifyMedia(nextId, { checksum, size: bytes.length });
      await mongoose.connection.transaction(async session => {
        await retainCloudMedia([nextId], session);
        const result = await model.updateOne({ _id: record._id, [versionField]: version, [mediaField]: assetId || null }, { $set: { [mediaField]: nextId } }, { session });
        if (!result.matchedCount) throw new Error('Branding changed during migration.');
        await queueCloudMedia([assetId], session);
      });
      assetId = nextId;
      totals.copied++;
    } finally { await discardCloudMedia([staged?.mediaAsset, record[mediaField]]); }
  }
  if (purge) {
    await verifyMedia(assetId, { checksum, size: bytes.length });
    const result = await model.updateOne({ _id: record._id, [versionField]: version, [mediaField]: assetId }, { $unset: { [bytesField]: '' } });
    if (!result.matchedCount) throw new Error('Branding changed during legacy cleanup.');
    totals.purged++;
  }
}

export async function migrateLegacyMedia({ purge = false } = {}) {
  const totals = { copied: 0, purged: 0, failed: 0 };
  const handle = async operation => {
    try { await operation(); }
    catch (error) { totals.failed++; console.error('Media migration item failed', error.code || error.publicMessage || error.message || error.name); }
  };
  for await (const record of Attachment.find(attachmentLegacy).select('+bytes').cursor()) await handle(() => migrateAttachment(record, purge, totals));
  for (const model of [SiteSettings, BrandingVersion]) {
    for await (const record of model.find(brandingLegacy).select('+logoBytes +wordmarkBytes').cursor()) {
      for (const kind of brandKinds) await handle(() => migrateBrandImage(model, record, kind, purge, totals));
    }
  }
  return totals;
}
