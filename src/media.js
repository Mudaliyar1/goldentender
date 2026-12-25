import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setInterval, clearInterval } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import cloudinary from 'cloudinary';
import mongoose from 'mongoose';
import { Attachment, BrandingVersion, ClientRequest, Content, MediaAsset, SiteSettings } from './db.js';
import { workspaceError } from './workspace-data.js';

const stageLifetime = 24 * 60 * 60_000;
let provider = null;
let legacyForTests = false;
let usageCache = null;
let configuredCloudName = '';

export function cloudinaryProvider(credentials) {
  const api = cloudinary.v2;
  const options = { ...credentials, secure: true };
  return {
    async imageVariant(asset, width) {
      const url = api.url(asset.publicId, { ...options, resource_type: 'image', type: 'authenticated',
        sign_url: true, format: 'webp', transformation: [{ width, crop: 'limit', quality: 'auto' }] });
      const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('image/webp')) {
        await response.body?.cancel();
        throw new Error('Image transformation unavailable.');
      }
      return Readable.fromWeb(response.body);
    },
    async upload(source, asset) {
      const uploadOptions = { ...options, public_id: asset.publicId, resource_type: asset.resourceType, type: 'authenticated',
        overwrite: false, timeout: 120_000 };
      const large = asset.size >= 20 * 1024 ** 2;
      let stream;
      const uploaded = new Promise((resolve, reject) => {
        const callback = (error, result) => error ? reject(error) : resolve(result);
        stream = large ? api.uploader.upload_chunked_stream({ ...uploadOptions, chunk_size: 10 * 1024 ** 2 }, callback)
          : api.uploader.upload_stream(uploadOptions, callback);
      });
      if (!stream) return uploaded;
      let result;
      try { [result] = await Promise.all([uploaded, pipeline(source, stream)]); }
      catch (error) { source.destroy(); stream.destroy(); throw error; }
      if (result.public_id !== asset.publicId || result.resource_type !== asset.resourceType || result.type !== 'authenticated') throw new Error('Cloudinary returned unexpected asset metadata.');
      return { size: result.bytes, format: result.format || asset.format };
    },
    async download(asset) {
      // The signed URL is used exclusively on the server; access still passes through Golden Tender.
      const url = api.utils.private_download_url(asset.publicId, asset.resourceType === 'raw' ? '' : asset.format, {
        ...options, resource_type: asset.resourceType, type: 'authenticated', expires_at: Math.floor(Date.now() / 1000) + 600,
      });
      let lastError;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
          if (response.ok && response.body) return Readable.fromWeb(response.body);
          const cldError = response.headers.get('x-cld-error') || '';
          const message = `Cloudinary media HTTP ${response.status}${cldError ? `: ${cldError}` : ''}`;
          if ((response.status === 429 || response.status >= 500) && attempt === 0) {
            lastError = new Error(message);
            await delay(300);
            continue;
          }
          throw new Error(message);
        } catch (error) {
          lastError = error;
          if (attempt === 0 && error.name !== 'AbortError' && !String(error.message).startsWith('Cloudinary media HTTP 40')) {
            await delay(300);
            continue;
          }
          throw error;
        }
      }
      throw lastError || new Error('Cloudinary media could not be retrieved.');
    },
    async remove(asset) {
      const result = await api.uploader.destroy(asset.publicId, { ...options, resource_type: asset.resourceType, type: 'authenticated', invalidate: true, timeout: 60_000 });
      if (!['ok', 'not found'].includes(result.result)) throw new Error('Cloudinary media deletion did not complete.');
    },
    async usage() {
      const scanType = async (resourceType) => {
        let bytes = 0, count = 0, gtBytes = 0, gtCount = 0, nextCursor = undefined, pages = 0, truncated = false;
        do {
          const page = await api.api.resources({ ...options, resource_type: resourceType, max_results: 500, ...(nextCursor ? { next_cursor: nextCursor } : {}) });
          for (const item of page.resources || []) {
            const size = Number(item.bytes) || 0;
            bytes += size;
            count += 1;
            if (typeof item.public_id === 'string' && item.public_id.startsWith('golden-tender/')) {
              gtBytes += size;
              gtCount += 1;
            }
          }
          nextCursor = page.next_cursor;
          pages += 1;
          if (nextCursor && pages >= 10) { truncated = true; break; }
        } while (nextCursor);
        return { bytes, count, gtBytes, gtCount, truncated };
      };
      const [usageResult, imageResult, rawResult, videoResult] = await Promise.allSettled([
        api.api.usage(options),
        scanType('image'),
        scanType('raw'),
        scanType('video'),
      ]);
      if (usageResult.status !== 'fulfilled') throw usageResult.reason;
      const result = usageResult.value;
      const scans = [imageResult, rawResult, videoResult].filter(entry => entry.status === 'fulfilled').map(entry => entry.value);
      const hasLiveScan = imageResult.status === 'fulfilled' || rawResult.status === 'fulfilled';
      return {
        plan: result.plan,
        storageBytes: result.storage?.usage,
        storageCredits: result.storage?.credits_usage,
        bandwidthBytes: result.bandwidth?.usage,
        bandwidthCredits: result.bandwidth?.credits_usage,
        transformations: result.transformations?.usage,
        transformationsCredits: result.transformations?.credits_usage,
        creditsUsed: result.credits?.usage,
        creditsLimit: result.credits?.limit,
        creditsPercent: result.credits?.used_percent,
        requests: result.requests,
        resources: result.resources,
        derivedResources: result.derived_resources,
        objectsUsed: result.objects?.usage,
        objectsLimit: result.objects?.limit,
        imageMaxBytes: result.media_limits?.image_max_size_bytes,
        rawMaxBytes: result.media_limits?.raw_max_size_bytes,
        updated: result.last_updated,
        ...(hasLiveScan ? {
          liveBytes: scans.reduce((sum, s) => sum + s.bytes, 0),
          liveCount: scans.reduce((sum, s) => sum + s.count, 0),
          liveImageBytes: imageResult.status === 'fulfilled' ? imageResult.value.bytes : 0,
          liveImageCount: imageResult.status === 'fulfilled' ? imageResult.value.count : 0,
          liveRawBytes: rawResult.status === 'fulfilled' ? rawResult.value.bytes : 0,
          liveRawCount: rawResult.status === 'fulfilled' ? rawResult.value.count : 0,
          liveVideoBytes: videoResult.status === 'fulfilled' ? videoResult.value.bytes : 0,
          liveVideoCount: videoResult.status === 'fulfilled' ? videoResult.value.count : 0,
          liveGoldenTenderBytes: scans.reduce((sum, s) => sum + s.gtBytes, 0),
          liveGoldenTenderCount: scans.reduce((sum, s) => sum + s.gtCount, 0),
          liveTruncated: scans.some(s => s.truncated),
        } : {}),
      };
    },
  };
}

export function configureMedia(config, override = null) {
  provider = override || (config.cloudinary ? cloudinaryProvider(config.cloudinary) : null);
  legacyForTests = Boolean(config.legacyMediaForTests);
  configuredCloudName = config.cloudinary?.cloud_name || '';
  usageCache = null;
}
export const cloudMediaEnabled = () => Boolean(provider);
export const cloudMediaAccount = () => configuredCloudName;
export const allowsLegacyMedia = () => legacyForTests;
export const mediaUnavailable = () => workspaceError(503, 'Cloudinary media storage is unavailable. Check the server configuration and try again.');

const idsOf = ids => [...new Set(ids.filter(Boolean).map(String))];

export async function stageCloudMedia(source, { filename, size, resourceType, purpose }) {
  if (!provider) throw mediaUnavailable();
  const id = new mongoose.Types.ObjectId();
  const suffix = filename.split('.').at(-1).toLowerCase();
  const format = /^[a-z0-9]{1,10}$/.test(suffix) ? suffix : 'bin';
  const publicId = `golden-tender/${purpose}/${id}${resourceType === 'raw' ? '.' + format : ''}`;
  const asset = await MediaAsset.create({ _id: id, publicId, resourceType, size, format, cleanupAfter: new Date(Date.now() + stageLifetime) });
  const hash = createHash('sha256');
  const hashing = new Transform({ transform(chunk, _encoding, callback) { hash.update(chunk); callback(null, chunk); } });
  const heartbeat = setInterval(() => MediaAsset.updateOne({ _id: id, state: 'staging' }, { $set: { cleanupAfter: new Date(Date.now() + stageLifetime) } })
    .catch(error => console.error('Media staging heartbeat failed', error.code || error.name)), 10 * 60_000);
  heartbeat.unref();
  try {
    const [result] = await Promise.all([provider.upload(hashing, asset), pipeline(source, hashing)]);
    if (result.size !== size) throw new Error('Uploaded media size did not match.');
    const checksum = hash.digest('hex');
    const updated = await MediaAsset.updateOne({ _id: id, state: 'staging' }, { $set: { size: result.size, format: result.format, checksum, state: 'ready' } });
    if (!updated.matchedCount) throw new Error('Media upload staging expired.');
    return { mediaAsset: id, checksum };
  } catch (error) {
    source.destroy();
    hashing.destroy();
    console.error('Cloudinary upload failed', error.code || error.name || 'upload error');
    await discardCloudMedia([id]);
    throw workspaceError(503, 'Cloudinary could not store the file. Check the file size and media service, then try again.');
  } finally { clearInterval(heartbeat); }
}

// Every reference change writes the asset record inside the same MongoDB transaction.
export async function retainCloudMedia(ids, session) {
  const unique = idsOf(ids);
  if (!unique.length) return;
  const result = await MediaAsset.updateMany({ _id: { $in: unique }, state: 'ready' }, { $unset: { cleanupAfter: '' }, $inc: { refRevision: 1 } }, { session });
  if (result.matchedCount !== unique.length) throw mediaUnavailable();
}
export async function queueCloudMedia(ids, session) {
  const unique = idsOf(ids);
  if (unique.length) await MediaAsset.updateMany({ _id: { $in: unique }, state: 'ready' }, { $set: { cleanupAfter: new Date() } }, { session });
}

async function referenced(id, session) {
  const images = { $or: [{ logoMedia: id }, { wordmarkMedia: id }] };
  return await Attachment.exists({ mediaAsset: id }).session(session)
    || await SiteSettings.exists(images).session(session)
    || await BrandingVersion.exists(images).session(session)
    || await Content.exists({ 'media.mediaAsset': id }).session(session)
    || await ClientRequest.exists({ 'paymentProof.mediaAsset': id }).session(session);
}

// Claimed assets cannot acquire new references. Failed remote deletions remain in the cleanup queue.
export async function discardCloudMedia(ids, { onlyDue = false } = {}) {
  if (!provider) return;
  for (const id of idsOf(ids)) {
    try {
      const asset = await mongoose.connection.transaction(async session => {
        const filter = { _id: id, ...(onlyDue ? { cleanupAfter: { $lte: new Date() } } : {}) };
        const record = await MediaAsset.findOneAndUpdate(filter, { $set: { state: 'deleting', cleanupAfter: new Date() } }, { session, returnDocument: 'after' }).lean();
        if (!record) return null;
        if (await referenced(id, session)) {
          await MediaAsset.updateOne({ _id: id }, { $set: { state: 'ready' }, $unset: { cleanupAfter: '' } }, { session });
          return null;
        }
        return record;
      });
      if (!asset) continue;
      await provider.remove(asset);
      await MediaAsset.deleteOne({ _id: id, state: 'deleting' });
    } catch (error) { console.error('Cloudinary media cleanup failed', error.code || error.name || 'cleanup error'); }
  }
}

export async function cleanupCloudMedia() {
  if (!provider) return;
  const cursor = MediaAsset.find({ cleanupAfter: { $lte: new Date() } }, '_id').lean().cursor();
  for await (const asset of cursor) await discardCloudMedia([asset._id], { onlyDue: true });
}

export async function openCloudMedia(id, checksum = undefined) {
  if (!provider) throw mediaUnavailable();
  const asset = await MediaAsset.findOne({ _id: id, state: 'ready', ...(checksum ? { checksum } : {}) }).lean();
  if (!asset) throw mediaUnavailable();
  return provider.download(asset);
}
export async function openCloudImageVariant(id, width) {
  if (!provider?.imageVariant || ![160, 320, 640, 960, 1280].includes(width)) return null;
  const asset = await MediaAsset.findOne({ _id: id, state: 'ready', resourceType: 'image' }).lean();
  return asset ? provider.imageVariant(asset, width) : null;
}
export const mediaMatches = (id, checksum) => MediaAsset.exists({ _id: id, checksum, state: 'ready' });

export async function removeBrandingVersion(id, session) {
  const removed = await BrandingVersion.findOneAndDelete({ _id: id }, { session }).select('logoMedia wordmarkMedia').lean();
  if (removed) await queueCloudMedia([removed.logoMedia, removed.wordmarkMedia], session);
  return removed;
}

export async function cloudMediaUsage({ refresh = false } = {}) {
  const [[registered], site] = await Promise.all([
    MediaAsset.aggregate([{ $match: { state: 'ready' } }, { $group: { _id: null, bytes: { $sum: '$size' }, count: { $sum: 1 } } }]),
    SiteSettings.findById('site', 'cloudStorageCapacityGiB').lean(),
  ]);
  let remoteError = '';
  if (provider?.usage && (refresh || !usageCache || usageCache.expires < Date.now())) {
    try { usageCache = { value: await provider.usage(), expires: Date.now() + 5 * 60_000, error: '' }; }
    catch {
      remoteError = 'Could not fetch a live reading from Cloudinary right now. Showing tracked Golden Tender asset totals.';
      usageCache = { value: usageCache?.value || null, expires: Date.now() + 60_000, error: remoteError };
    }
  }
  const remote = usageCache?.value || null;
  const trackedBytes = registered?.bytes || 0;
  const liveStorageBytes = remote?.liveBytes != null
    ? remote.liveBytes
    : remote?.storageBytes != null
      ? remote.storageBytes
      : trackedBytes;
  const configuredCapacityGB = Number(site?.cloudStorageCapacityGiB) > 0 ? Number(site.cloudStorageCapacityGiB) : null;
  const capacityBytes = configuredCapacityGB ? configuredCapacityGB * 1024 ** 3 : null;
  const quota = capacityBytes ? {
    capacity: capacityBytes,
    used: liveStorageBytes,
    remaining: Math.max(0, capacityBytes - liveStorageBytes),
    percent: liveStorageBytes / capacityBytes * 100,
  } : null;
  return {
    enabled: Boolean(provider),
    cloudName: configuredCloudName,
    trackedBytes,
    count: registered?.count || 0,
    liveStorageBytes,
    configuredCapacityGB,
    quota,
    remote,
    remoteError: remoteError || usageCache?.error || '',
  };
}
