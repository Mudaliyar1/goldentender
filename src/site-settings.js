import { createHash } from 'node:crypto';
import multer from 'multer';
import sharp from 'sharp';
import { z } from 'zod';
import { AccessLock, BrandingVersion, SiteSettings } from './db.js';
import { csrf, permit } from './security.js';
import { guard } from './traffic.js';
import { urlSafe } from './tenders.js';
import { auditable, missingEntry, workspaceError } from './workspace-data.js';

const id = 'site';
const route = '/admin/settings';
const maxLogo = 2 * 1024 * 1024;
const upload = multer({ storage: multer.memoryStorage(), limits: { files: 1, fields: 1, fileSize: maxLogo, parts: 3 } });
const images = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp' };
function validLogoHeader(file) {
  const bytes = file?.buffer;
  if (!bytes || bytes.length < 12) return false;
  if (file.mimetype === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (file.mimetype === 'image/jpeg') return bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
  return file.mimetype === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
}
export const siteDefaults = Object.freeze({
  siteName: 'Golden Tender', legalName: '', tagline: 'Tender discovery for India.',
  seoDescription: 'Search and research tender notices in India.',
  contactEmail: '', phone: '', whatsapp: '', address: '', gstin: '', supportHours: '', mapUrl: '',
  instagram: '', facebook: '', twitter: '', linkedin: '', youtube: '',
  maintenance: false, maintenanceMessage: 'We’re carrying out scheduled maintenance. Please check back shortly.',
  attachmentLimit: 10, attachmentMaxMb: 2, attachmentSizeUnit: 'MB',
  mfaRequired: false,
  logoVersion: '', wordmarkVersion: '', wordmarkMode: 'text', revision: 0,
  wordmarkWidth: 160, wordmarkHeight: 38, wordmarkMobileWidth: 112, wordmarkMobileHeight: 30,
  showSiteName: true, logoWidth: 42, logoHeight: 36, logoMobileWidth: 32, logoMobileHeight: 28,
  siteNameSize: 22, siteNameMobileSize: 19,
  brandOffsetX: 0, brandOffsetY: 0, brandMobileOffsetX: 0, brandMobileOffsetY: 0,
  logoPlacement: 'left', brandAlignment: 'left', brandVerticalAlignment: 'center',
});

const brandDimensions = [
  ['logoWidth', 'Desktop logo width', 16, 300], ['logoHeight', 'Desktop logo height', 16, 160],
  ['logoMobileWidth', 'Mobile logo width', 16, 200], ['logoMobileHeight', 'Mobile logo height', 16, 120],
  ['siteNameSize', 'Desktop name size', 12, 48], ['siteNameMobileSize', 'Mobile name size', 12, 32],
  ['wordmarkWidth', 'Desktop text image width', 16, 300], ['wordmarkHeight', 'Desktop text image height', 12, 160],
  ['wordmarkMobileWidth', 'Mobile text image width', 16, 200], ['wordmarkMobileHeight', 'Mobile text image height', 12, 120],
  ['brandOffsetX', 'Desktop horizontal offset', -64, 64], ['brandOffsetY', 'Desktop vertical offset', -40, 40],
  ['brandMobileOffsetX', 'Mobile horizontal offset', -24, 24], ['brandMobileOffsetY', 'Mobile vertical offset', -24, 24],
];
const brandPositions = [
  ['logoPlacement', 'Logo position relative to name', ['left', 'right', 'top', 'bottom']],
  ['brandAlignment', 'Header horizontal alignment', ['left', 'center', 'right']],
  ['brandVerticalAlignment', 'Header vertical alignment', ['top', 'center', 'bottom']],
];

export const siteSections = [
  { key: 'brand', title: 'Brand and search', fields: [
    ['siteName', 'Website name', 80], ['legalName', 'Legal company name', 150], ['tagline', 'Footer tagline', 160],
    ['seoDescription', 'Default search description', 160, 'textarea'],
  ] },
  { key: 'contact', title: 'Company and contact details', fields: [
    ['contactEmail', 'Contact email', 254, 'email'], ['phone', 'Contact number', 30, 'tel'],
    ['whatsapp', 'WhatsApp number with country code', 30, 'tel'], ['address', 'Office address', 520, 'textarea'],
    ['gstin', 'GSTIN', 15], ['supportHours', 'Support hours', 100], ['mapUrl', 'Directions URL', 1000, 'url'],
  ] },
  { key: 'social', title: 'Social profiles', fields: [
    ['instagram', 'Instagram URL or handle', 300], ['facebook', 'Facebook URL or handle', 300],
    ['twitter', 'X / Twitter URL or handle', 300], ['linkedin', 'LinkedIn URL', 300],
    ['youtube', 'YouTube URL or handle', 300],
  ] },
];
const editable = [...siteSections.flatMap((group) => group.fields), ['maintenanceMessage', 'Maintenance message', 600]];
const settingTabs = [
  ['brand', 'Brand and search'], ['logo', 'Website logo'], ['contact', 'Company and contact'],
  ['social', 'Social profiles'], ['maintenance', 'Maintenance'], ['security', 'Security'], ['uploads', 'Tender uploads'],
];
export const attachmentBytes = (settings) => Math.round((settings?.attachmentMaxMb ?? siteDefaults.attachmentMaxMb) * 1024 * 1024);
function uploadDisplay(settings) {
  const unit = settings.attachmentSizeUnit === 'GB' ? 'GB' : 'MB';
  const value = Number((settings.attachmentMaxMb / (unit === 'GB' ? 1024 : 1)).toPrecision(12));
  return { attachmentSize: value, attachmentSizeUnit: unit, attachmentSizeLabel: `${value} ${unit}` };
}
export const socialSites = {
  instagram: ['Instagram', ['instagram.com'], 'https://www.instagram.com/'],
  facebook: ['Facebook', ['facebook.com', 'fb.com'], 'https://www.facebook.com/'],
  twitter: ['X / Twitter', ['x.com', 'twitter.com'], 'https://x.com/'],
  linkedin: ['LinkedIn', ['linkedin.com']],
  youtube: ['YouTube', ['youtube.com', 'youtu.be'], 'https://www.youtube.com/@'],
};
const httpsUrl = (value) => urlSafe(value) && new URL(value).protocol === 'https:';
const phoneLink = (value) => value.replace(/[^+\d]/g, '');
export function validateSiteSettings(body) {
  const values = {};
  const errors = {};
  for (const [field, title, length] of editable) {
    const raw = body[field];
    if (raw !== undefined && typeof raw !== 'string') { values[field] = ''; errors[field] = `Enter a value for ${title.toLowerCase()}.`; continue; }
    const value = (raw || '').trim();
    if (value.length > length) errors[field] = `Use up to ${length} characters.`;
    values[field] = value.slice(0, length);
  }
  values.maintenance = body.maintenance === 'on';
  if (!values.siteName) errors.siteName = 'Enter the website name.';
  if (values.contactEmail && !z.email().safeParse(values.contactEmail).success) errors.contactEmail = 'Enter a valid email address.';
  for (const field of ['phone', 'whatsapp']) {
    const input = values[field];
    const count = input.replace(/\D/g, '').length;
    if (input && (!/^\+?[\d() .-]+$/.test(input) || count < 7 || count > 15)) errors[field] = 'Enter a contact number with 7 to 15 digits.';
  }
  if (values.whatsapp && !values.whatsapp.startsWith('+')) errors.whatsapp = 'Include the international country code, starting with +.';
  values.gstin = values.gstin.toUpperCase();
  if (values.gstin && !/^[A-Z\d]{15}$/.test(values.gstin)) errors.gstin = 'Enter a 15-character GSTIN.';
  if (values.mapUrl && !httpsUrl(values.mapUrl)) errors.mapUrl = 'Enter an HTTPS link to your location.';
  for (const [field, [label, domains, prefix]] of Object.entries(socialSites)) {
    const input = values[field];
    if (!input) continue;
    if (prefix && /^@?[a-z0-9_.-]{1,75}$/i.test(input)) { values[field] = prefix + input.replace(/^@/, ''); continue; }
    const host = httpsUrl(input) ? new URL(input).hostname.toLowerCase() : '';
    if (!domains.some((domain) => host === domain || host.endsWith('.' + domain))) {
      errors[field] = `Enter an HTTPS link to a ${label} profile${prefix ? ' or a handle' : ''}.`;
    }
  }
  return { values, errors };
}

export async function readSite() {
  const record = await SiteSettings.findById(id, Object.keys(siteDefaults).join(' ')).lean();
  const settings = { ...siteDefaults, ...record };
  if (settings.wordmarkMode !== 'image' || !settings.wordmarkVersion) settings.wordmarkMode = 'text';
  for (const [key, , min, max] of brandDimensions) {
    if (!Number.isInteger(settings[key]) || settings[key] < min || settings[key] > max) settings[key] = siteDefaults[key];
  }
  for (const [key, , choices] of brandPositions) {
    if (!choices.includes(settings[key])) settings[key] = siteDefaults[key];
  }
  return {
    ...settings,
    ...uploadDisplay(settings),
    hasContact: Boolean(settings.legalName || settings.address || settings.phone || settings.contactEmail || settings.gstin
      || settings.supportHours || settings.mapUrl || settings.whatsapp || Object.keys(socialSites).some((key) => settings[key])),
    logoUrl: settings.logoVersion ? `/assets/site-logo/${settings.logoVersion}.webp` : '',
    wordmarkUrl: settings.wordmarkVersion ? `/assets/site-wordmark/${settings.wordmarkVersion}.webp` : '',
    phoneUrl: settings.phone ? 'tel:' + phoneLink(settings.phone) : '',
    whatsappUrl: settings.whatsapp ? 'https://wa.me/' + settings.whatsapp.replace(/\D/g, '') : '',
    profiles: Object.entries(socialSites).filter(([key]) => settings[key]).map(([key, [label]]) => ({ label, url: settings[key] })),
  };
}

export async function sendBrandStyles(req, res) {
  const site = await readSite();
  res.type('text/css').set('Cache-Control', 'no-cache').send(
    ':root{' + brandDimensions.map(([key]) => '--brand-' + key.replace(/^brand([A-Z])/, (_, first) => first.toLowerCase()).replace(/[A-Z]/g, letter => '-' + letter.toLowerCase()) + ':' + site[key] + 'px').join(';') + '}'
  );
}

function sendBrandImage(kind) {
  return async (req, res) => {
    const version = req.params.version;
    if (!/^[a-f0-9]{64}$/.test(version)) return res.status(404).end();
    const bytes = kind + 'Bytes';
    const record = await SiteSettings.findOne({ _id: id, [kind + 'Version']: version }).select('+' + bytes);
    if (!record?.[bytes]) return res.status(404).end();
    res.type('image/webp').set('Cache-Control', 'public, max-age=31536000, immutable').send(record[bytes]);
  };
}
export const sendSiteLogo = sendBrandImage('logo');
export const sendSiteWordmark = sendBrandImage('wordmark');

const brandFields = ['siteName', 'showSiteName', 'wordmarkMode',
  ...brandDimensions.map(([key]) => key), ...brandPositions.map(([key]) => key)];

function validateBrandLayout(body, site) {
  const values = { showSiteName: body.showSiteName === 'on' };
  const errors = {};
  const siteName = body.siteName ?? site.siteName;
  if (typeof siteName !== 'string' || !siteName.trim() || siteName.trim().length > 80) errors.siteName = 'Enter a website name of up to 80 characters.';
  else values.siteName = siteName.trim();
  const mode = body.wordmarkMode ?? site.wordmarkMode;
  if (!['text', 'image'].includes(mode) || (mode === 'image' && !site.wordmarkUrl)) errors.wordmarkMode = 'Upload and save a text PNG before choosing the image option.';
  else values.wordmarkMode = mode;
  for (const [key, , min, max] of brandDimensions) {
    const raw = body[key];
    const value = raw === undefined && (min < 0 || key.startsWith('wordmark')) ? site[key]
      : typeof raw === 'string' && /^-?\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(value) || value < min || value > max) errors[key] = 'Enter a value from ' + min + ' to ' + max + ' pixels.';
    else values[key] = value;
  }
  for (const [key, , choices] of brandPositions) {
    const raw = body[key];
    const choice = choices.includes(raw) ? raw : typeof raw === 'string' && /^\d$/.test(raw) ? choices[Number(raw)] : undefined;
    if (!choice) errors[key] = 'Choose a valid position.';
    else values[key] = choice;
  }
  return { values, errors };
}

function brandRevision(body) {
  const revision = typeof body.revision === 'string' && /^\d{1,12}$/.test(body.revision) ? Number(body.revision) : -1;
  if (!Number.isSafeInteger(revision) || revision < 0) throw workspaceError(409, 'Reload website settings before saving.');
  return revision;
}

function brandConflict() {
  return workspaceError(409, 'Website settings changed. Reload the page before saving again.');
}

export function registerSiteSettings(router) {
  const access = permit('settings');
  const render = async (res, values = res.locals.site, errors = {}, status = 200, saved = '', tab = 'brand') => {
    const tabs = settingTabs.filter(([key]) => res.locals.user.role === 'superadmin' || !['security', 'uploads'].includes(key));
    if (!tabs.some(([key]) => key === tab)) return res.status(403).page('message', { title: 'Access denied', message: 'This setting is restricted.' });
    const brandVersions = tab === 'logo' ? await BrandingVersion.find({}, 'number name createdAt settings.siteName settings.wordmarkMode settings.showSiteName logoVersion wordmarkVersion').sort({ number: -1 }).lean() : [];
    return res.status(status).page('site-settings', { title: 'Website settings', values, errors, groups: siteSections, saved, tabs, tab, brandDimensions, brandPositions, brandVersions });
  };
  const superAdmin = (req, res, next) => req.user.role === 'superadmin' ? next()
    : res.status(403).page('message', { title: 'Access denied', message: 'Only super administrators can change this setting.' });
  router.post('/settings/two-factor', access, superAdmin, guard('STAFF_WRITE'), async (req, res) => {
    if (!['enable', 'disable'].includes(req.body.action)) throw workspaceError(422, 'Choose a two-factor authentication setting.');
    const enabled = req.body.action === 'enable';
    await auditable(req, enabled ? 'site.mfa.enabled' : 'site.mfa.disabled', async (session) => {
      await SiteSettings.updateOne({ _id: id }, {
        $set: { mfaRequired: enabled }, $inc: { revision: 1 },
      }, { upsert: true, session });
      return id;
    });
    res.redirect(303, route + '?tab=security&saved=two-factor');
  });
  const renderLimits = (res, values = res.locals.site, error = '', status = 200, saved = false) =>
    render(res, values, error ? { attachmentSize: error } : {}, status, saved ? 'Tender upload limits saved.' : '', 'uploads');
  router.get('/settings/attachments', access, superAdmin, (req, res) =>
    renderLimits(res, res.locals.site, '', 200, req.query.saved === '1'));
  router.post('/settings/attachments', access, superAdmin, guard('STAFF_WRITE'), async (req, res) => {
    const input = z.object({
      attachmentLimit: z.string().regex(/^\d{1,2}$/).transform(Number).pipe(z.number().int().min(0).max(20)),
      attachmentSize: z.string().regex(/^\d+(?:\.\d+)?$/).transform(Number),
      attachmentSizeUnit: z.enum(['MB', 'GB']),
    }).safeParse({ ...req.body,
      attachmentSize: req.body.attachmentSize ?? req.body.attachmentMaxMb,
      attachmentSizeUnit: req.body.attachmentSizeUnit ?? 'MB',
    });
    const bytes = input.success ? Math.round(input.data.attachmentSize * (input.data.attachmentSizeUnit === 'GB' ? 1024 ** 3 : 1024 ** 2)) : 0;
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes === Number.MAX_SAFE_INTEGER) {
      return renderLimits(res, { ...res.locals.site, ...req.body }, 'Enter a file count from 0 to 20 and a positive size in MB or GB.', 422);
    }
    const values = { attachmentLimit: input.data.attachmentLimit, attachmentMaxMb: bytes / 1024 ** 2, attachmentSizeUnit: input.data.attachmentSizeUnit };
    await auditable(req, 'site.attachment-limits.updated', async (session) => {
      await SiteSettings.updateOne({ _id: id }, { $set: values, $inc: { revision: 1 } }, { upsert: true, session });
      return id;
    });
    res.redirect(303, route + '?tab=uploads&saved=attachments');
  });
  router.get('/settings', access, (req, res) => render(res, res.locals.site, {}, 200,
    req.query.saved === 'brand-version' ? 'Branding version saved. Restore it to apply its settings.'
      : req.query.saved === 'brand-restored' ? 'Branding version restored.' : req.query.saved === 'brand-deleted' ? 'Branding version deleted.'
      : req.query.saved === 'logo' ? 'Logo settings saved.' : req.query.saved === 'details' ? 'Website settings saved.'
      : req.query.saved === 'two-factor' ? 'Two-factor authentication settings saved.' : req.query.saved === 'attachments' ? 'Tender upload limits saved.' : '',
    req.query.tab || 'brand'));
  router.post('/settings', access, guard('STAFF_WRITE'), async (req, res) => {
    const tab = req.body.tab;
    const selected = siteSections.find(group => group.key === tab)?.fields.map(([field]) => field);
    const fields = tab === 'maintenance' ? ['maintenance', 'maintenanceMessage'] : selected;
    if (tab && !fields) throw workspaceError(422, 'Choose a settings tab.');
    const input = fields
      ? { ...res.locals.site, maintenance: res.locals.site.maintenance ? 'on' : '', ...Object.fromEntries(fields.map(field => [field, req.body[field]])) }
      : req.body;
    const validated = validateSiteSettings(input);
    const values = fields ? Object.fromEntries(fields.map(field => [field, validated.values[field]])) : validated.values;
    const errors = fields ? Object.fromEntries(Object.entries(validated.errors).filter(([field]) => fields.includes(field))) : validated.errors;
    const revision = typeof req.body.revision === 'string' && /^\d{1,12}$/.test(req.body.revision) ? Number(req.body.revision) : -1;
    if (Object.keys(errors).length) return render(res, { ...res.locals.site, ...values, revision }, errors, 422, '', tab || 'brand');
    try {
      const target = await auditable(req, 'site.settings.updated', async (session) => {
        const result = await SiteSettings.updateOne({ _id: id, revision }, { $set: values, $inc: { revision: 1 } },
          { upsert: revision === 0, session });
        return result.matchedCount || result.upsertedCount ? id : null;
      });
      if (!target) throw workspaceError(409, 'Website settings changed. Reload the page before saving again.');
    } catch (error) {
      if (error.code === 11000) throw workspaceError(409, 'Website settings changed. Reload the page before saving again.');
      throw error;
    }
    res.redirect(303, route + `?tab=${tab || 'brand'}&saved=details`);
  });
  router.post('/settings/logo/layout', access, guard('STAFF_WRITE'), async (req, res) => {
    const { values, errors } = validateBrandLayout(req.body, res.locals.site);
    if (Object.keys(errors).length) return render(res, { ...res.locals.site, ...values }, errors, 422, '', 'logo');
    const revision = brandRevision(req.body);
    try {
      const target = await auditable(req, 'site.brand-layout.updated', async session => {
        const result = await SiteSettings.updateOne({ _id: id, revision }, { $set: values, $inc: { revision: 1 } },
          { upsert: revision === 0, session });
        return result.matchedCount || result.upsertedCount ? id : null;
      });
      if (!target) throw workspaceError(409, 'Website settings changed. Reload the page before saving again.');
    } catch (error) {
      if (error.code === 11000) throw workspaceError(409, 'Website settings changed. Reload the page before saving again.');
      throw error;
    }
    res.redirect(303, route + '?tab=logo&saved=logo');
  });
  router.post('/settings/logo/versions', access, guard('STAFF_WRITE'), async (req, res) => {
    const { values, errors } = validateBrandLayout(req.body, res.locals.site);
    const name = typeof req.body.versionName === 'string' ? req.body.versionName.trim() : '';
    if (!name || name.length > 80) errors.versionName = 'Enter a version name of up to 80 characters.';
    if (Object.keys(errors).length) return render(res, { ...res.locals.site, ...values, versionName: name }, errors, 422, '', 'logo');
    const revision = brandRevision(req.body);
    await auditable(req, 'site.brand-version.saved', async session => {
      const current = await SiteSettings.findById(id).select('+logoBytes +wordmarkBytes').session(session);
      if ((current?.revision ?? 0) !== revision) throw brandConflict();
      const images = {};
      for (const kind of ['logo', 'wordmark']) {
        const version = current?.[kind + 'Version'];
        const bytes = current?.[kind + 'Bytes'];
        if (version && !bytes?.length) throw workspaceError(409, 'A current branding image is unavailable. Upload it again before saving a version.');
        if (version) Object.assign(images, { [kind + 'Version']: version, [kind + 'Bytes']: bytes });
      }
      const counter = await AccessLock.findOneAndUpdate({ _id: 'branding-version' }, { $inc: { revision: 1 } },
        { upsert: true, returnDocument: 'after', session }).lean();
      const [saved] = await BrandingVersion.create([{ number: counter.revision, name, settings: values, actor: req.user._id, ...images }], { session });
      return saved._id;
    });
    res.redirect(303, route + '?tab=logo&saved=brand-version#branding-versions');
  });
  router.post('/settings/logo/versions/:id/restore', access, guard('STAFF_WRITE'), async (req, res) => {
    const revision = brandRevision(req.body);
    try {
      await auditable(req, 'site.brand-version.restored', async session => {
        const saved = await BrandingVersion.findById(req.params.id).select('+logoBytes +wordmarkBytes').session(session);
        if (!saved) throw missingEntry();
        const settings = Object.fromEntries(brandFields.map(key => [key, saved.settings[key] ?? siteDefaults[key]]));
        const unset = {};
        for (const kind of ['logo', 'wordmark']) {
          const version = saved[kind + 'Version'];
          const bytes = saved[kind + 'Bytes'];
          if (version) {
            if (!bytes?.length) throw workspaceError(409, 'An image in this branding version is unavailable.');
            settings[kind + 'Version'] = version;
            settings[kind + 'Bytes'] = bytes;
          } else {
            unset[kind + 'Version'] = '';
            unset[kind + 'Bytes'] = '';
          }
        }
        if (!settings.wordmarkVersion) settings.wordmarkMode = 'text';
        const update = { $set: settings, $inc: { revision: 1 } };
        if (Object.keys(unset).length) update.$unset = unset;
        const result = await SiteSettings.updateOne({ _id: id, revision }, update, { upsert: revision === 0, session });
        if (!result.matchedCount && !result.upsertedCount) throw brandConflict();
        return saved._id;
      });
    } catch (error) {
      if (error.code === 11000) throw brandConflict();
      throw error;
    }
    res.redirect(303, route + '?tab=logo&saved=brand-restored');
  });
  router.post('/settings/logo/versions/:id/delete', access, guard('STAFF_WRITE'), async (req, res) => {
    if (req.body.confirm !== 'yes') throw workspaceError(422, 'Confirm that you want to delete the branding version.');
    await auditable(req, 'site.brand-version.deleted', async session => {
      const removed = await BrandingVersion.deleteOne({ _id: req.params.id }, { session });
      if (!removed.deletedCount) throw missingEntry();
      return req.params.id;
    });
    res.redirect(303, route + '?tab=logo&saved=brand-deleted#branding-versions');
  });
  for (const kind of ['logo', 'wordmark']) {
    const wordmark = kind === 'wordmark';
    const label = wordmark ? 'text PNG' : 'logo';
    const versionField = kind + 'Version';
    const bytesField = kind + 'Bytes';
    router.post('/settings/' + kind, access, guard('UPLOAD'), upload.single(kind), csrf, async (req, res) => {
      const file = req.file;
      let bytes;
      try {
        if (!validLogoHeader(file) || (wordmark && file.mimetype !== 'image/png')) throw new Error('Unrecognised image type');
        const image = sharp(file.buffer, { limitInputPixels: 12_000_000, failOn: 'error' });
        const meta = await image.metadata();
        if (meta.format !== images[file.mimetype] || (meta.pages || 1) > 1) throw new Error('Invalid image');
        bytes = await image.rotate().resize(640, 320, { fit: 'inside', withoutEnlargement: true })
          .webp(wordmark ? { lossless: true } : { quality: 90 }).toBuffer();
      } catch {
        const message = wordmark ? 'Choose a valid, static PNG text image up to 2 MB.' : 'Choose a valid, static PNG, JPEG or WebP logo up to 2 MB.';
        return render(res, res.locals.site, { [kind]: message }, 422, '', 'logo');
      }
      const values = { [versionField]: createHash('sha256').update(bytes).digest('hex'), [bytesField]: bytes };
      if (wordmark) Object.assign(values, { wordmarkMode: 'image', showSiteName: true });
      await auditable(req, 'site.' + kind + '.updated', async session => {
        await SiteSettings.updateOne({ _id: id }, { $set: values, $inc: { revision: 1 } }, { upsert: true, session });
        return id;
      });
      res.redirect(303, route + '?tab=logo&saved=logo');
    });
    router.post('/settings/' + kind + '/remove', access, guard('UPLOAD'), async (req, res) => {
      if (req.body.confirm !== 'yes') return render(res, res.locals.site, { [kind]: 'Confirm that you want to remove the current ' + label + '.' }, 422, '', 'logo');
      await auditable(req, 'site.' + kind + '.removed', async session => {
        const change = { $unset: { [versionField]: '', [bytesField]: '' }, $inc: { revision: 1 } };
        if (wordmark) change.$set = { wordmarkMode: 'text' };
        const result = await SiteSettings.updateOne({ _id: id, [versionField]: { $type: 'string' } }, change, { session });
        return result.modifiedCount ? id : null;
      });
      res.redirect(303, route + '?tab=logo&saved=logo');
    });
  }
}
