import { createHash } from 'node:crypto';
import multer from 'multer';
import sharp from 'sharp';
import { z } from 'zod';
import { SiteSettings } from './db.js';
import { csrf, permit } from './security.js';
import { guard } from './traffic.js';
import { urlSafe } from './tenders.js';
import { auditable, workspaceError } from './workspace-data.js';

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
  logoVersion: '', revision: 0,
});

export const siteSections = [
  { title: 'Brand and search', fields: [
    ['siteName', 'Website name', 80], ['legalName', 'Legal company name', 150], ['tagline', 'Footer tagline', 160],
    ['seoDescription', 'Default search description', 160, 'textarea'],
  ] },
  { title: 'Company and contact details', fields: [
    ['contactEmail', 'Contact email', 254, 'email'], ['phone', 'Contact number', 30, 'tel'],
    ['whatsapp', 'WhatsApp number with country code', 30, 'tel'], ['address', 'Office address', 520, 'textarea'],
    ['gstin', 'GSTIN', 15], ['supportHours', 'Support hours', 100], ['mapUrl', 'Directions URL', 1000, 'url'],
  ] },
  { title: 'Social profiles', fields: [
    ['instagram', 'Instagram URL or handle', 300], ['facebook', 'Facebook URL or handle', 300],
    ['twitter', 'X / Twitter URL or handle', 300], ['linkedin', 'LinkedIn URL', 300],
    ['youtube', 'YouTube URL or handle', 300],
  ] },
];
const editable = [...siteSections.flatMap((group) => group.fields), ['maintenanceMessage', 'Maintenance message', 600]];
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
  return {
    ...settings,
    hasContact: Boolean(settings.legalName || settings.address || settings.phone || settings.contactEmail || settings.gstin
      || settings.supportHours || settings.mapUrl || settings.whatsapp || Object.keys(socialSites).some((key) => settings[key])),
    logoUrl: settings.logoVersion ? `/assets/site-logo/${settings.logoVersion}.webp` : '',
    phoneUrl: settings.phone ? 'tel:' + phoneLink(settings.phone) : '',
    whatsappUrl: settings.whatsapp ? 'https://wa.me/' + settings.whatsapp.replace(/\D/g, '') : '',
    profiles: Object.entries(socialSites).filter(([key]) => settings[key]).map(([key, [label]]) => ({ label, url: settings[key] })),
  };
}

export async function sendSiteLogo(req, res) {
  const version = req.params.version;
  if (!/^[a-f0-9]{64}$/.test(version)) return res.status(404).end();
  const record = await SiteSettings.findOne({ _id: id, logoVersion: version }).select('+logoBytes');
  if (!record?.logoBytes) return res.status(404).end();
  res.type('image/webp').set('Cache-Control', 'public, max-age=31536000, immutable').send(record.logoBytes);
}

export function registerSiteSettings(router) {
  const access = permit('settings');
  const render = (res, values = res.locals.site, errors = {}, status = 200, saved = '') => res.status(status).page('site-settings', {
    title: 'Website settings', values, errors, groups: siteSections, saved,
  });
  router.get('/settings', access, (req, res) => render(res, res.locals.site, {}, 200,
    req.query.saved === 'logo' ? 'Logo settings saved.' : req.query.saved === 'details' ? 'Website settings saved.' : ''));
  router.post('/settings', access, guard('STAFF_WRITE'), async (req, res) => {
    const { values, errors } = validateSiteSettings(req.body);
    const revision = typeof req.body.revision === 'string' && /^\d{1,12}$/.test(req.body.revision) ? Number(req.body.revision) : -1;
    if (Object.keys(errors).length) return render(res, { ...res.locals.site, ...values, revision }, errors, 422);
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
    res.redirect(303, route + '?saved=details');
  });
  router.post('/settings/logo', access, guard('UPLOAD'), upload.single('logo'), csrf, async (req, res) => {
    const file = req.file;
    let logo;
    try {
      if (!validLogoHeader(file)) throw new Error('Unrecognised image type');
      const image = sharp(file.buffer, { limitInputPixels: 12_000_000, failOn: 'error' });
      const meta = await image.metadata();
      if (meta.format !== images[file.mimetype] || (meta.pages || 1) > 1) throw new Error('Invalid image');
      logo = await image.rotate().resize(640, 320, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 90 }).toBuffer();
    } catch {
      return render(res, res.locals.site, { logo: 'Choose a valid, static PNG, JPEG or WebP logo up to 2 MB.' }, 422);
    }
    const logoVersion = createHash('sha256').update(logo).digest('hex');
    await auditable(req, 'site.logo.updated', async (session) => {
      await SiteSettings.updateOne({ _id: id }, { $set: { logoVersion, logoBytes: logo }, $inc: { revision: 1 } }, { upsert: true, session });
      return id;
    });
    res.redirect(303, route + '?saved=logo');
  });
  router.post('/settings/logo/remove', access, guard('UPLOAD'), async (req, res) => {
    if (req.body.confirm !== 'yes') return render(res, res.locals.site, { logo: 'Confirm that you want to remove the current logo.' }, 422);
    await auditable(req, 'site.logo.removed', async (session) => {
      const result = await SiteSettings.updateOne({ _id: id, logoVersion: { $type: 'string' } }, {
        $unset: { logoBytes: '', logoVersion: '' }, $inc: { revision: 1 },
      }, { session });
      return result.modifiedCount ? id : null;
    });
    res.redirect(303, route + '?saved=logo');
  });
}
