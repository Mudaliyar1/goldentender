import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeToResponse, responseClosed } from './http-stream.js';
import multer from 'multer';
import sharp from 'sharp';
import { z } from 'zod';
import { AccessLock, BrandingVersion, GradientVersion, SiteSettings, ThemeVersion } from './db.js';
import { hasEmojiOrControl } from './auth.js';
import { csrf, permit } from './security.js';
import { guard } from './traffic.js';
import { cleanSurfaceColors, expandGradientSubmission, glassSurfaceSelectors, gradientCss, gradientGroups, resolveGradients, validateGradients } from './gradients.js';
import { urlSafe } from './tenders.js';
import { auditable, missingEntry, workspaceError } from './workspace-data.js';
import { allowsLegacyMedia, cloudMediaEnabled, discardCloudMedia, mediaMatches, mediaUnavailable, openCloudMedia, queueCloudMedia, removeBrandingVersion, retainCloudMedia, stageCloudMedia } from './media.js';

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
  contactEmail: '', phone: '', whatsapp: '', whatsappMessage: 'Hello, I would like to know more about tender plans and bidding support.', address: '', gstin: '', supportHours: '', mapUrl: '',
  instagram: '', facebook: '', twitter: '', linkedin: '', youtube: '',
  maintenance: false, maintenanceMessage: 'We’re carrying out scheduled maintenance. Please check back shortly.',
  attachmentLimit: 10, attachmentMaxMb: 2, attachmentSizeUnit: 'MB',
  importMaxMb: 100, importMaxRows: 100000,
  closingSoonValue: 48, closingSoonUnit: 'hours', closingSoonMs: 48 * 3_600_000, closingSoonLabel: '48 hours',
  mfaRequired: false,
  logoVersion: '', wordmarkVersion: '', wordmarkMode: 'text', revision: 0,
  wordmarkWidth: 160, wordmarkHeight: 38, wordmarkMobileWidth: 112, wordmarkMobileHeight: 30,
  showSiteName: true, logoWidth: 42, logoHeight: 36, logoMobileWidth: 32, logoMobileHeight: 28,
  siteNameSize: 22, siteNameMobileSize: 19,
  brandOffsetX: 0, brandOffsetY: 0, brandMobileOffsetX: 0, brandMobileOffsetY: 0,
  logoPlacement: 'left', brandAlignment: 'left', brandVerticalAlignment: 'center',
  themeFontFamily: 'Inter', themeGoogleFont: false, themeFontUrl: '',
  themeBgColor: '#FFFFFF', themeTextColor: '#252525', themeCardColor: '#F2F3F5',
  themeBtnBgColor: '#F5A000', themeBtnTextColor: '#252525', themeBtnColor: '#F5A000',
  gradients: {}, seasonalTheme: 'normal',
});

export const themeFontSuggestions = [
  'Inter', 'Poppins', 'Roboto', 'Open Sans', 'Montserrat', 'Plus Jakarta Sans',
  'DM Sans', 'Lato', 'Nunito', 'Work Sans', 'Noto Sans', 'Merriweather', 'Playfair Display', 'System UI',
];
const systemFontFamilies = new Set(['inter', 'system-ui', 'system ui', 'sans-serif', 'serif', 'monospace', 'arial', 'georgia', 'segoe ui', 'times new roman']);
export const seasonalThemes = [
  { key: 'normal', name: 'Golden Tender classic', description: 'Your existing website colors and gradients.', colors: ['#FFFFFF', '#F2F3F5', '#F5A000'] },
  { key: 'diwali', name: 'Diwali', description: 'Glowing diyas and golden light.', colors: ['#FFF7E6', '#F5DEB4', '#A65700'] },
  { key: 'holi', name: 'Holi', description: 'Floating colors and blooming petals.', colors: ['#FFF3F8', '#E8D8F6', '#A43579'] },
  { key: 'navratri', name: 'Navratri', description: 'Dandiya, marigolds and festive rhythm.', colors: ['#FFF4E6', '#F4D8E8', '#A12C64'] },
  { key: 'dussehra', name: 'Dussehra', description: 'Decorative bows, arrows and saffron light.', colors: ['#FFF8E8', '#F5D8AC', '#A64E13'] },
  { key: 'ganesh-chaturthi', name: 'Ganesh Chaturthi', description: 'Lotus petals and marigold accents.', colors: ['#FFF6E8', '#F4D8CB', '#A54D27'] },
  { key: 'onam', name: 'Onam', description: 'Pookalam flowers and Kerala boat motifs.', colors: ['#FFFBE6', '#E8EBC9', '#52712B'] },
  { key: 'pongal', name: 'Pongal', description: 'Harvest sunshine and decorated clay pots.', colors: ['#FFF7DF', '#F0DEB6', '#98530C'] },
  { key: 'makar-sankranti', name: 'Makar Sankranti', description: 'Colorful kites and clear winter skies.', colors: ['#F1F9FF', '#D4E7F5', '#28628D'] },
  { key: 'baisakhi', name: 'Baisakhi', description: 'Golden wheat and harvest light.', colors: ['#FFF8E5', '#F1E0AD', '#92610D'] },
  { key: 'bihu', name: 'Bihu', description: 'Assamese dhol and woven red accents.', colors: ['#FFF5EF', '#F1D8CC', '#9D372E'] },
  { key: 'durga-puja', name: 'Durga Puja', description: 'Ornamental arches and warm lamps.', colors: ['#FFF5ED', '#F1D5CB', '#A4322D'] },
  { key: 'raksha-bandhan', name: 'Raksha Bandhan', description: 'Ornate rakhis and delicate threads.', colors: ['#FFF5F2', '#F2DCE6', '#A24465'] },
  { key: 'janmashtami', name: 'Janmashtami', description: 'Flute, peacock colors and a decorated pot.', colors: ['#F1F8FF', '#D9E9F0', '#286B70'] },
  { key: 'eid', name: 'Eid', description: 'Crescent moon and illuminated lanterns.', colors: ['#F0FAF5', '#D6EAE1', '#276B55'] },
  { key: 'maha-shivratri', name: 'Maha Shivratri', description: 'Moonlit trident and flowing blue light.', colors: ['#F1F5FF', '#DDE4F5', '#485B91'] },
  { key: 'lohri', name: 'Lohri', description: 'Warm bonfire embers and harvest tones.', colors: ['#FFF4E5', '#F6D7B5', '#A5481B'] },
  { key: 'ugadi', name: 'Ugadi', description: 'Fresh mango leaves and spring blossoms.', colors: ['#F6FAE9', '#E0E9BF', '#52732B'] },
  { key: 'gudi-padwa', name: 'Gudi Padwa', description: 'Saffron silk and festive gudi motifs.', colors: ['#FFF5E5', '#F2DFB5', '#A65B13'] },
  { key: 'vishu', name: 'Vishu', description: 'Golden kanikonna blossoms and lamps.', colors: ['#FFFAE5', '#F0E2AA', '#90640D'] },
  { key: 'buddha-purnima', name: 'Buddha Purnima', description: 'Quiet lotus petals and moonlight.', colors: ['#FFF8EC', '#F0E2D0', '#95652B'] },
  { key: 'guru-nanak-jayanti', name: 'Guru Nanak Jayanti', description: 'Soft golden lamps and radiant light.', colors: ['#FFF8E8', '#F2E2C5', '#96611D'] },
  { key: 'christmas', name: 'Christmas', description: 'Evergreen, snow and cranberry accents.', colors: ['#F3FAF5', '#DCEDE2', '#AD3041'] },
  { key: 'new-year', name: 'New Year', description: 'Champagne gold and midnight-blue accents.', colors: ['#F5F6FF', '#DFE4F4', '#4757A0'] },
  { key: 'independence-day', name: 'Independence Day', description: 'Tricolor ribbons and Ashoka Chakra motifs.', colors: ['#FFF8EF', '#E3EEDB', '#396A47'] },
  { key: 'republic-day', name: 'Republic Day', description: 'Tricolor ribbons and Ashoka Chakra motifs.', colors: ['#FFF8EF', '#E3EEDB', '#396A47'] },
];

const themeColorFields = [
  ['themeBgColor', 'Website background color', '#FFFFFF'],
  ['themeTextColor', 'Text font color', '#252525'],
  ['themeCardColor', 'Card background color', '#F2F3F5'],
  ['themeBtnBgColor', 'Button background color', '#F5A000'],
  ['themeBtnTextColor', 'Button text color', '#252525'],
  ['themeBtnColor', 'Button border & accent color', '#F5A000'],
];
const themeFields = ['themeFontFamily', 'themeGoogleFont', 'themeFontUrl', ...themeColorFields.map(([key]) => key)];
const validHex = (value) => typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/.test(value.trim()) ? value.trim().toUpperCase() : '';
const validFontFamily = (value) => typeof value === 'string' && /^[A-Za-z0-9 ,'"-]{1,80}$/.test(value.trim()) && !/[{};:()<>\\]/.test(value);
const validGoogleFontUrl = (value) => {
  if (!value) return true;
  if (!urlSafe(value) || value.length > 500) return false;
  const parsed = new URL(value);
  return parsed.protocol === 'https:' && parsed.hostname === 'fonts.googleapis.com';
};
function darkenHex(hex, amount = 0.12) {
  const clean = validHex(hex);
  if (!clean) return '#E69400';
  const r = Math.max(0, Math.round(parseInt(clean.slice(1, 3), 16) * (1 - amount)));
  const g = Math.max(0, Math.round(parseInt(clean.slice(3, 5), 16) * (1 - amount)));
  const b = Math.max(0, Math.round(parseInt(clean.slice(5, 7), 16) * (1 - amount)));
  return `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}
function resolveFontCssStack(fontFamily = 'Inter') {
  const raw = validFontFamily(fontFamily) ? fontFamily.trim() : 'Inter';
  const primary = raw.split(',')[0].replace(/["']/g, '').trim();
  const lower = primary.toLowerCase();
  if (!primary || lower === 'inter') return '"Inter", "Segoe UI", system-ui, -apple-system, BlinkMacSystemFont, sans-serif';
  if (lower === 'system ui' || lower === 'system-ui') return 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const safeName = primary.replace(/[^A-Za-z0-9 -]/g, '').trim();
  return safeName
    ? `"${safeName}", "Inter", "Segoe UI", system-ui, -apple-system, BlinkMacSystemFont, sans-serif`
    : '"Inter", "Segoe UI", system-ui, -apple-system, BlinkMacSystemFont, sans-serif';
}
function resolveGoogleFontHref(settings) {
  if (settings.themeFontUrl && validGoogleFontUrl(settings.themeFontUrl)) return settings.themeFontUrl;
  if (!settings.themeGoogleFont) return '';
  const raw = validFontFamily(settings.themeFontFamily) ? settings.themeFontFamily.trim() : '';
  const primary = raw.split(',')[0].replace(/["']/g, '').trim();
  if (!primary || systemFontFamilies.has(primary.toLowerCase())) return '';
  return `https://fonts.googleapis.com/css2?family=${encodeURIComponent(primary)}:wght@400;500;600;700&display=swap`;
}
function validateThemeSettings(body) {
  const values = { themeGoogleFont: body.themeGoogleFont === 'on' };
  const errors = {};
  const rawFont = typeof body.themeFontFamily === 'string' ? body.themeFontFamily.trim() : '';
  if (!rawFont || !validFontFamily(rawFont)) {
    errors.themeFontFamily = 'Enter a font name (letters, numbers, spaces, commas, or hyphens up to 80 characters).';
    values.themeFontFamily = rawFont.slice(0, 80);
  } else {
    values.themeFontFamily = rawFont;
  }
  const rawUrl = typeof body.themeFontUrl === 'string' ? body.themeFontUrl.trim() : '';
  if (rawUrl && !validGoogleFontUrl(rawUrl)) {
    errors.themeFontUrl = 'Enter a valid HTTPS Google Fonts URL (https://fonts.googleapis.com/...).';
  }
  values.themeFontUrl = rawUrl;
  for (const [key, label] of themeColorFields) {
    const hex = validHex(body[key]);
    if (!hex) {
      errors[key] = `Enter a valid 6-digit hex color for ${label.toLowerCase()} (for example #F5A000).`;
      values[key] = typeof body[key] === 'string' ? body[key].trim().slice(0, 16) : '';
    } else {
      values[key] = hex;
    }
  }
  return { values, errors };
}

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
    ['whatsapp', 'WhatsApp number with country code', 30, 'tel'],
    ['whatsappMessage', 'WhatsApp pre-filled chat message', 300, 'textarea'],
    ['address', 'Office address', 520, 'textarea'],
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
  ['brand', 'Brand and search'], ['logo', 'Website logo'], ['theme', 'Theme & fonts'], ['seasonal', 'Seasonal themes'], ['gradients', 'Gradients'], ['contact', 'Company and contact'],
  ['social', 'Social profiles'], ['maintenance', 'Maintenance'], ['closing', 'Closing soon'], ['security', 'Security'], ['uploads', 'Tender uploads'], ['imports', 'Import limits'],
];
const closingSoonMultipliers = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 };
export function resolveClosingSoon(settings) {
  const unit = Object.hasOwn(closingSoonMultipliers, settings?.closingSoonUnit) ? settings.closingSoonUnit : siteDefaults.closingSoonUnit;
  const raw = Number(settings?.closingSoonValue);
  const value = Number.isInteger(raw) && raw >= 1 && raw * closingSoonMultipliers[unit] <= 365 * 86_400_000 ? raw : siteDefaults.closingSoonValue;
  const resolvedUnit = Number.isInteger(raw) && raw >= 1 && raw * closingSoonMultipliers[unit] <= 365 * 86_400_000 ? unit : siteDefaults.closingSoonUnit;
  const ms = value * closingSoonMultipliers[resolvedUnit];
  const singular = resolvedUnit.slice(0, -1);
  return {
    closingSoonValue: value,
    closingSoonUnit: resolvedUnit,
    closingSoonMs: ms,
    closingSoonLabel: `${value} ${value === 1 ? singular : resolvedUnit}`,
  };
}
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
    if (input && (hasEmojiOrControl(input) || !/^\+?[0-9][0-9() -]{5,22}[0-9]$/.test(input) || count < 7 || count > 15)) {
      errors[field] = 'Enter a valid 7 to 15 digit contact number without letters or emojis.';
    }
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

function buildGoogleMapEmbedUrl(mapUrl, address) {
  const raw = typeof mapUrl === 'string' ? mapUrl.trim() : '';
  const addr = typeof address === 'string' ? address.replace(/\s+/g, ' ').trim() : '';
  const embedQuery = (query) => `https://maps.google.com/maps?q=${encodeURIComponent(query)}&z=15&output=embed`;

  if (raw) {
    try {
      const parsed = new URL(raw);
      const host = parsed.hostname.toLowerCase();
      if (parsed.protocol === 'https:') {
        if ((host === 'www.google.com' || host === 'google.com' || host === 'maps.google.com')
          && (parsed.pathname.startsWith('/maps/embed') || parsed.searchParams.get('output') === 'embed')) {
          return parsed.href;
        }
        const coordMatch = parsed.href.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
        if (coordMatch) return embedQuery(`${coordMatch[1]},${coordMatch[2]}`);
        const q = parsed.searchParams.get('q') || parsed.searchParams.get('query') || parsed.searchParams.get('ll') || parsed.searchParams.get('destination');
        if (q && q.trim()) return embedQuery(q.trim());
        const placeMatch = parsed.pathname.match(/\/maps\/place\/([^/]+)/i);
        if (placeMatch) {
          const decoded = decodeURIComponent(placeMatch[1].replace(/\+/g, ' ')).trim();
          if (decoded) return embedQuery(decoded);
        }
      }
    } catch {
      // Fall back to address if Directions URL cannot be parsed.
    }
  }
  return addr ? embedQuery(addr) : '';
}

export async function readSite() {
  const record = await SiteSettings.findById(id, [...Object.keys(siteDefaults), 'gradientVersionSelections'].join(' ')).lean();
  const settings = { ...siteDefaults, ...record };
  if (!Number.isInteger(settings.importMaxMb) || settings.importMaxMb < 1 || settings.importMaxMb > 1024) settings.importMaxMb = siteDefaults.importMaxMb;
  if (!Number.isInteger(settings.importMaxRows) || settings.importMaxRows < 1 || settings.importMaxRows > 1000000) settings.importMaxRows = siteDefaults.importMaxRows;
  if (settings.wordmarkMode !== 'image' || !settings.wordmarkVersion) settings.wordmarkMode = 'text';
  for (const [key, , min, max] of brandDimensions) {
    if (!Number.isInteger(settings[key]) || settings[key] < min || settings[key] > max) settings[key] = siteDefaults[key];
  }
  for (const [key, , choices] of brandPositions) {
    if (!choices.includes(settings[key])) settings[key] = siteDefaults[key];
  }
  for (const [key, , fallback] of themeColorFields) {
    settings[key] = validHex(settings[key]) || fallback;
  }
  if (!validFontFamily(settings.themeFontFamily)) settings.themeFontFamily = siteDefaults.themeFontFamily;
  if (!validGoogleFontUrl(settings.themeFontUrl)) settings.themeFontUrl = '';
  settings.themeGoogleFont = Boolean(settings.themeGoogleFont);
  settings.gradients = resolveGradients(settings.gradients);
  if (!seasonalThemes.some(theme => theme.key === settings.seasonalTheme)) settings.seasonalTheme = 'normal';
  return {
    ...settings,
    seasonalThemeName: seasonalThemes.find(theme => theme.key === settings.seasonalTheme)?.name || 'Classic',
    themeGoogleFontHref: resolveGoogleFontHref(settings),
    ...uploadDisplay(settings),
    ...resolveClosingSoon(settings),
    hasContact: Boolean(settings.legalName || settings.address || settings.phone || settings.contactEmail || settings.gstin
      || settings.supportHours || settings.mapUrl || settings.whatsapp || Object.keys(socialSites).some((key) => settings[key])),
    logoUrl: settings.logoVersion ? `/assets/site-logo/${settings.logoVersion}.webp` : '',
    wordmarkUrl: settings.wordmarkVersion ? `/assets/site-wordmark/${settings.wordmarkVersion}.webp` : '',
    mapEmbedUrl: buildGoogleMapEmbedUrl(settings.mapUrl, settings.address),
    phoneUrl: settings.phone ? 'tel:' + phoneLink(settings.phone) : '',
    whatsappUrl: (() => {
      const digits = settings.whatsapp ? settings.whatsapp.replace(/\D/g, '') : '';
      if (!digits) return '';
      const msg = (settings.whatsappMessage || '').trim();
      return msg ? `https://wa.me/${digits}?text=${encodeURIComponent(msg)}` : `https://wa.me/${digits}`;
    })(),
    profiles: Object.entries(socialSites).filter(([key]) => settings[key]).map(([key, [label]]) => ({ key, label, url: settings[key] })),
  };
}

export async function sendBrandStyles(req, res) {
  const site = await readSite();
  const brandVars = brandDimensions.map(([key]) =>
    '--brand-' + key.replace(/^brand([A-Z])/, (_, first) => first.toLowerCase()).replace(/[A-Z]/g, letter => '-' + letter.toLowerCase()) + ':' + site[key] + 'px');
  const btnHover = site.themeBtnBgColor === '#F5A000' ? '#E69400' : darkenHex(site.themeBtnBgColor, 0.12);
  const btnHoverBorder = site.themeBtnColor === '#F5A000' ? '#B57400' : darkenHex(site.themeBtnColor, 0.16);
  const themeVars = [
    `--color-paper:${site.themeBgColor}`,
    `--color-ink:${site.themeTextColor}`,
    `--color-navy:${site.themeTextColor}`,
    `--color-card:${site.themeCardColor}`,
    `--color-panel:${site.themeCardColor}`,
    `--color-accent:${site.themeBtnColor}`,
    `--color-accent-border:${site.themeBtnColor}`,
    `--color-accent-hover:${btnHover}`,
    `--color-btn-bg:${site.themeBtnBgColor}`,
    `--color-btn-text:${site.themeBtnTextColor}`,
    `--color-btn-border:${site.themeBtnColor}`,
    `--color-btn-hover-bg:${btnHover}`,
    `--color-btn-hover-border:${btnHoverBorder}`,
    `--font-sans:${resolveFontCssStack(site.themeFontFamily)}`,
  ];
  const gradientVars = gradientGroups.flatMap(({ key }) => {
    const config = site.gradients[key];
    return [`--surface-gradient-${key}:${gradientCss(config)}`, `--surface-blur-${key}:${config.type === 'glass' ? `blur(${config.blur}px)` : 'none'}`, `--surface-base-${key}:${config.type === 'glass' ? 'transparent' : 'initial'}`];
  });
  const previews = gradientGroups.map(({ key }) => `[data-gradient-card="${key}"] [data-gradient-preview]{background-image:var(--surface-gradient-${key})}`).join('');
  const glassRules = gradientGroups.filter(({ key }) => site.gradients[key].type === 'glass').map(({ key }) => {
    const config = site.gradients[key];
    const strength = config.shine / 100;
    return `${glassSurfaceSelectors[key]}{border-color:rgb(255 255 255 / ${Math.max(.45, strength)} )!important;box-shadow:inset 0 1px 1px rgb(255 255 255 / ${Math.max(.45, strength)}),inset 1px 0 1px rgb(255 255 255 / .45),0 1px 2px rgb(40 60 85 / .12),0 8px 24px rgb(40 60 85 / .14)!important}`;
  }).join('');
  const seasonalRules = seasonalThemes.filter(theme => theme.key !== 'normal').map(({ key, colors }) => {
    const [background, card, accent] = colors;
    const variables = `--season-bg:${background};--season-card:${card};--season-accent:${accent}`;
    return `.view-home:has(.seasonal-theme[data-season="${key}"]) #main,.seasonal-theme[data-season="${key}"],.seasonal-preview[data-season="${key}"]{${variables}}`
      + `body[data-site-season="${key}"]{--color-paper:${background};--color-card:${card};--color-panel:${card};--color-accent:${accent};--color-accent-border:${accent};--color-btn-bg:${accent};--color-btn-border:${accent};--color-btn-text:#FFFFFF;--color-btn-hover-bg:${accent};--color-btn-hover-border:${accent}}`;
  }).join('');
  res.type('text/css').set('Cache-Control', 'no-cache').send(`:root{${[...brandVars, ...themeVars, ...gradientVars].join(';')}}${previews}${glassRules}${seasonalRules}`);
}

function sendBrandImage(kind) {
  return async (req, res) => {
    const version = req.params.version;
    if (!/^[a-f0-9]{64}$/.test(version)) return res.status(404).end();
    const bytes = kind + 'Bytes';
    const record = await SiteSettings.findOne({ _id: id, [kind + 'Version']: version }).select('+' + bytes);
    if (!record) return res.status(404).end();
    let stream;
    if (record[kind + 'Media'] && req.method !== 'HEAD') {
      try { stream = await openCloudMedia(record[kind + 'Media'], version); }
      catch { if (!record[bytes]) return res.status(503).end(); }
    }
    if (responseClosed(res)) { stream?.destroy(); return; }
    if (!record[kind + 'Media'] && !record[bytes]) return res.status(404).end();
    res.type('image/webp').set('Cache-Control', 'public, max-age=31536000, immutable');
    if (req.method === 'HEAD') return res.end();
    if (stream) return pipeToResponse(stream, res);
    return res.send(record[bytes]);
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

const imageKinds = ['logo', 'wordmark'];
const mediaReferences = record => imageKinds.map(kind => record?.[kind + 'Media']).filter(Boolean);

async function brandImageSnapshot(record) {
  const images = {}, staged = [];
  try {
    for (const kind of imageKinds) {
      const version = record?.[kind + 'Version'];
      if (!version) continue;
      images[kind + 'Version'] = version;
      if (record[kind + 'Media'] && await mediaMatches(record[kind + 'Media'], version)) { images[kind + 'Media'] = record[kind + 'Media']; continue; }
      const bytes = record[kind + 'Bytes'];
      if (!bytes?.length) throw workspaceError(409, 'A branding image is unavailable. Upload it again before saving or restoring a version.');
      if (cloudMediaEnabled()) {
        const asset = await stageCloudMedia(Readable.from([bytes]), { filename: kind + '.webp', size: bytes.length, resourceType: 'image', purpose: 'branding' });
        images[kind + 'Media'] = asset.mediaAsset;
        staged.push(asset.mediaAsset);
      } else if (allowsLegacyMedia()) images[kind + 'Bytes'] = bytes;
      else throw mediaUnavailable();
    }
    return { images, staged };
  } catch (error) { await discardCloudMedia(staged); throw error; }
}

export function registerSiteSettings(router) {
  const access = permit('settings');
  const render = async (res, values = res.locals.site, errors = {}, status = 200, saved = '', tab = 'brand') => {
    const tabs = settingTabs.filter(([key]) => res.locals.user.role === 'superadmin' || !['closing', 'security', 'uploads', 'imports', 'gradients', 'seasonal'].includes(key));
    if (!tabs.some(([key]) => key === tab)) return res.status(403).page('message', { title: 'Access denied', message: 'This setting is restricted.' });
    const [brandVersions, themeVersions, gradientVersions] = await Promise.all([
      tab === 'logo' ? BrandingVersion.find({}, 'number name createdAt settings.siteName settings.wordmarkMode settings.showSiteName logoVersion wordmarkVersion').sort({ number: -1 }).lean() : Promise.resolve([]),
      tab === 'theme' ? ThemeVersion.find({}, 'number name createdAt settings').sort({ number: -1 }).lean() : Promise.resolve([]),
      tab === 'gradients' ? GradientVersion.find({}, 'number name createdAt settings surfaceKey').sort({ number: -1 }).lean() : Promise.resolve([]),
    ]);
    const resolvedVersions = gradientVersions.map(version => ({ ...version, settings: resolveGradients(version.settings) }));
    const currentGradients = tab === 'gradients' ? resolveGradients(values.gradients) : {};
    const selections = res.locals.site.gradientVersionSelections || {};
    const activeGradientVersions = Object.fromEntries(gradientGroups.map(({ key }) => {
      if (tab !== 'gradients') return [key, ''];
      const matches = version => gradientCss(version.settings[version.surfaceKey || key]) === gradientCss(currentGradients[key]);
      const version = resolvedVersions.find(item => String(item._id) === selections[key] && matches(item));
      return [key, version ? String(version._id) : ''];
    }));
    return res.status(status).page('site-settings', {
      title: 'Website settings', values, errors, groups: siteSections, saved, tabs, tab,
      brandDimensions, brandPositions, brandVersions,
      themeColorFields, themeFontSuggestions, themeVersions,
      gradientVersions: resolvedVersions, activeGradientVersions, gradientCss,
      gradientDraftKeys: tab === 'gradients' && Object.keys(errors).length
        ? gradientGroups.filter(({ key }) => JSON.stringify(resolveGradients(values.gradients)[key]) !== JSON.stringify(res.locals.site.gradients[key])).map(({ key }) => key)
        : [],
      gradientGroups,
      cleanSurfaceColors, seasonalThemes,
    });
  };
  const superAdmin = (req, res, next) => req.user.role === 'superadmin' ? next()
    : res.status(403).page('message', { title: 'Access denied', message: 'Only super administrators can change this setting.' });
  router.post('/settings/import-limits', access, superAdmin, guard('STAFF_WRITE'), async (req, res) => {
    const mb = /^\d+$/.test(req.body.importMaxMb || '') ? Number(req.body.importMaxMb) : 0;
    const rows = /^\d+$/.test(req.body.importMaxRows || '') ? Number(req.body.importMaxRows) : 0;
    if (!Number.isSafeInteger(mb) || mb < 1 || mb > 1024 || !Number.isSafeInteger(rows) || rows < 1 || rows > 1000000) {
      return render(res, { ...res.locals.site, ...req.body }, { importLimits: 'Enter 1–1,024 MB and 1–1,000,000 rows.' }, 422, '', 'imports');
    }
    await auditable(req, 'site.import-limits.updated', async session => {
      await SiteSettings.updateOne({ _id: id }, { $set: { importMaxMb: mb, importMaxRows: rows }, $inc: { revision: 1 } }, { upsert: true, session });
      return id;
    });
    res.redirect(303, route + '?tab=imports&saved=import-limits');
  });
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
  router.post('/settings/closing-soon', access, superAdmin, guard('STAFF_WRITE'), async (req, res) => {
    const unit = typeof req.body.closingSoonUnit === 'string' ? req.body.closingSoonUnit : '';
    const rawValue = typeof req.body.closingSoonValue === 'string' && /^\d{1,6}$/.test(req.body.closingSoonValue.trim())
      ? Number(req.body.closingSoonValue.trim()) : NaN;
    const valid = Object.hasOwn(closingSoonMultipliers, unit) && Number.isInteger(rawValue) && rawValue >= 1
      && rawValue * closingSoonMultipliers[unit] <= 365 * 86_400_000;
    if (!valid) {
      return render(res, { ...res.locals.site, closingSoonValue: req.body.closingSoonValue, closingSoonUnit: unit },
        { closingSoonValue: 'Enter a whole number of minutes, hours, or days (up to 365 days).' }, 422, '', 'closing');
    }
    await auditable(req, 'site.closing-soon.updated', async (session) => {
      await SiteSettings.updateOne({ _id: id }, { $set: { closingSoonValue: rawValue, closingSoonUnit: unit }, $inc: { revision: 1 } }, { upsert: true, session });
      return id;
    });
    res.redirect(303, route + '?tab=closing&saved=closing');
  });
  router.get('/settings', access, (req, res) => render(res, res.locals.site, {}, 200,
    req.query.saved === 'gradient-version' ? 'Gradient version saved.'
      : req.query.saved === 'gradient-surface-applied' ? 'Gradient version applied to the selected card.'
      : req.query.saved === 'gradient-version-restored' ? 'Gradient version restored.'
      : req.query.saved === 'gradient-version-deleted' ? 'Gradient version deleted.'
      : req.query.saved === 'brand-version' ? 'Branding version saved. Restore it to apply its settings.'
      : req.query.saved === 'brand-restored' ? 'Branding version restored.' : req.query.saved === 'brand-deleted' ? 'Branding version deleted.'
      : req.query.saved === 'seasonal' ? 'Seasonal theme applied.'
      : req.query.saved === 'theme' ? 'Website font and colors saved.'
      : req.query.saved === 'theme-reset' ? 'Website theme and font restored to defaults.'
      : req.query.saved === 'theme-version' ? 'Theme version saved. You can switch back to it anytime.'
      : req.query.saved === 'theme-restored' ? 'Switched to selected theme version.'
      : req.query.saved === 'theme-deleted' ? 'Theme version deleted.'
      : req.query.saved === 'gradients' ? 'Website gradients saved.'
      : req.query.saved === 'gradients-reset' ? 'Default card and hero backgrounds restored.'
      : req.query.saved === 'logo' ? 'Logo settings saved.' : req.query.saved === 'details' ? 'Website settings saved.'
      : req.query.saved === 'closing' ? 'Closing soon window saved.'
      : req.query.saved === 'import-limits' ? 'Import limits saved.'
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
    const current = await SiteSettings.findById(id).select('+logoBytes +wordmarkBytes');
    if ((current?.revision ?? 0) !== revision) throw brandConflict();
    const { images, staged } = await brandImageSnapshot(current);
    try {
      await auditable(req, 'site.brand-version.saved', async session => {
        const latest = await SiteSettings.findById(id, 'revision').session(session);
        if ((latest?.revision ?? 0) !== revision) throw brandConflict();
        await retainCloudMedia(mediaReferences(images), session);
        const counter = await AccessLock.findOneAndUpdate({ _id: 'branding-version' }, { $inc: { revision: 1 } },
          { upsert: true, returnDocument: 'after', session }).lean();
        const [saved] = await BrandingVersion.create([{ number: counter.revision, name, settings: values, actor: req.user._id, ...images }], { session });
        return saved._id;
      });
    } finally { await discardCloudMedia(staged); }
    res.redirect(303, route + '?tab=logo&saved=brand-version#branding-versions');
  });
  router.post('/settings/logo/versions/:id/restore', access, guard('STAFF_WRITE'), async (req, res) => {
    const revision = brandRevision(req.body);
    const saved = await BrandingVersion.findById(req.params.id).select('+logoBytes +wordmarkBytes');
    if (!saved) throw missingEntry();
    const { images, staged } = await brandImageSnapshot(saved);
    let previous = [];
    try {
      await auditable(req, 'site.brand-version.restored', async session => {
        if (!await BrandingVersion.exists({ _id: saved._id }).session(session)) throw missingEntry();
        const current = await SiteSettings.findById(id, 'logoMedia wordmarkMedia').session(session);
        previous = mediaReferences(current);
        const settings = { ...Object.fromEntries(brandFields.map(key => [key, saved.settings[key] ?? siteDefaults[key]])), ...images };
        const unset = {};
        for (const kind of imageKinds) for (const suffix of ['Version', 'Bytes', 'Media']) if (!(kind + suffix in images)) unset[kind + suffix] = '';
        if (!settings.wordmarkVersion) settings.wordmarkMode = 'text';
        await retainCloudMedia(mediaReferences(images), session);
        const update = { $set: settings, $inc: { revision: 1 } };
        if (Object.keys(unset).length) update.$unset = unset;
        const result = await SiteSettings.updateOne({ _id: id, revision }, update, { upsert: revision === 0, session });
        if (!result.matchedCount && !result.upsertedCount) throw brandConflict();
        await queueCloudMedia(previous, session);
        return saved._id;
      });
    } catch (error) {
      if (error.code === 11000) throw brandConflict();
      throw error;
    } finally { await discardCloudMedia([...staged, ...previous]); }
    res.redirect(303, route + '?tab=logo&saved=brand-restored');
  });
  router.post('/settings/logo/versions/:id/delete', access, guard('STAFF_WRITE'), async (req, res) => {
    if (req.body.confirm !== 'yes') throw workspaceError(422, 'Confirm that you want to delete the branding version.');
    let removed;
    await auditable(req, 'site.brand-version.deleted', async session => {
      removed = await removeBrandingVersion(req.params.id, session);
      if (!removed) throw missingEntry();
      return req.params.id;
    });
    await discardCloudMedia(mediaReferences(removed));
    res.redirect(303, route + '?tab=logo&saved=brand-deleted#branding-versions');
  });
  router.post('/settings/seasonal', access, superAdmin, guard('STAFF_WRITE'), async (req, res) => {
    const selected = seasonalThemes.find(theme => theme.key === req.body.seasonalTheme);
    if (!selected) return render(res, res.locals.site, { seasonalTheme: 'Choose a theme.' }, 422, '', 'seasonal');
    const revision = brandRevision(req.body);
    try {
      const target = await auditable(req, 'site.seasonal.updated', async session => {
        const result = await SiteSettings.updateOne({ _id: id, revision }, {
          $set: { seasonalTheme: selected.key }, $inc: { revision: 1 },
        }, { upsert: revision === 0, session });
        return result.matchedCount || result.upsertedCount ? id : null;
      });
      if (!target) throw brandConflict();
    } catch (error) {
      if (error.code === 11000) throw brandConflict();
      throw error;
    }
    res.redirect(303, route + '?tab=seasonal&saved=seasonal');
  });
  router.post('/settings/theme', access, guard('STAFF_WRITE'), async (req, res) => {
    const { values, errors } = validateThemeSettings(req.body);
    if (Object.keys(errors).length) return render(res, { ...res.locals.site, ...values }, errors, 422, '', 'theme');
    const revision = brandRevision(req.body);
    try {
      const target = await auditable(req, 'site.theme.updated', async (session) => {
        const result = await SiteSettings.updateOne({ _id: id, revision }, { $set: values, $inc: { revision: 1 } }, { upsert: revision === 0, session });
        return result.matchedCount || result.upsertedCount ? id : null;
      });
      if (!target) throw brandConflict();
    } catch (error) {
      if (error.code === 11000) throw brandConflict();
      throw error;
    }
    res.redirect(303, route + '?tab=theme&saved=theme');
  });
  router.post('/settings/theme/reset', access, guard('STAFF_WRITE'), async (req, res) => {
    const revision = brandRevision(req.body);
    const defaults = Object.fromEntries(themeFields.map((key) => [key, siteDefaults[key]]));
    try {
      const target = await auditable(req, 'site.theme.reset', async (session) => {
        const result = await SiteSettings.updateOne({ _id: id, revision }, { $set: defaults, $inc: { revision: 1 } }, { upsert: revision === 0, session });
        return result.matchedCount || result.upsertedCount ? id : null;
      });
      if (!target) throw brandConflict();
    } catch (error) {
      if (error.code === 11000) throw brandConflict();
      throw error;
    }
    res.redirect(303, route + '?tab=theme&saved=theme-reset');
  });
  router.post('/settings/gradients', access, superAdmin, guard('STAFF_WRITE'), async (req, res) => {
    const { values, errors } = validateGradients(expandGradientSubmission(req.body, res.locals.site.gradients));
    if (Object.keys(errors).length) return render(res, { ...res.locals.site, gradients: values }, errors, 422, '', 'gradients');
    const revision = brandRevision(req.body);
    const gradientVersionSelections = { ...(res.locals.site.gradientVersionSelections || {}) };
    const requestedIds = [...new Set(gradientGroups.map(({ key }) => req.body[`version-${key}`])
      .filter(value => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value)))];
    const selectedVersions = requestedIds.length ? await GradientVersion.find({ _id: { $in: requestedIds } }).lean() : [];
    for (const { key } of gradientGroups) {
      if (gradientCss(values[key]) !== gradientCss(res.locals.site.gradients[key])) gradientVersionSelections[key] = null;
      const selected = selectedVersions.find(version => String(version._id) === req.body[`version-${key}`]);
      if (selected && gradientCss(resolveGradients(selected.settings)[selected.surfaceKey || key]) === gradientCss(values[key])) {
        gradientVersionSelections[key] = String(selected._id);
      }
    }
    try {
      const target = await auditable(req, 'site.gradients.updated', async session => {
        const result = await SiteSettings.updateOne({ _id: id, revision }, { $set: { gradients: values, gradientVersionSelections }, $inc: { revision: 1 } }, { upsert: revision === 0, session });
        return result.matchedCount || result.upsertedCount ? id : null;
      });
      if (!target) throw brandConflict();
    } catch (error) {
      if (error.code === 11000) throw brandConflict();
      throw error;
    }
    res.redirect(303, route + '?tab=gradients&saved=gradients');
  });
  router.post('/settings/gradients/versions', access, superAdmin, guard('STAFF_WRITE'), async (req, res) => {
    const { values, errors } = validateGradients(expandGradientSubmission(req.body, res.locals.site.gradients));
    const name = typeof req.body.versionName === 'string' ? req.body.versionName.trim() : '';
    if (!name || name.length > 80) errors.versionName = 'Enter a version name of up to 80 characters.';
    if (Object.keys(errors).length) return render(res, { ...res.locals.site, gradients: values, versionName: name }, errors, 422, '', 'gradients');
    const revision = brandRevision(req.body);
    try {
      await auditable(req, 'site.gradient-version.saved', async session => {
        const latest = await SiteSettings.findById(id, 'revision').session(session);
        if ((latest?.revision ?? 0) !== revision) throw brandConflict();
        const counter = await AccessLock.findOneAndUpdate({ _id: 'gradient-version' }, { $inc: { revision: 1 } },
          { upsert: true, returnDocument: 'after', session }).lean();
        const [saved] = await GradientVersion.create([{ number: counter.revision, name, settings: values, actor: req.user._id }], { session });
        return saved._id;
      });
    } catch (error) {
      if (error.code === 11000) throw brandConflict();
      throw error;
    }
    res.redirect(303, route + '?tab=gradients&saved=gradient-version#gradient-versions');
  });
  router.post('/settings/gradients/versions/card', access, superAdmin, guard('STAFF_WRITE'), async (req, res) => {
    const surface = gradientGroups.find(({ key }) => key === req.body.surface);
    if (!surface) throw workspaceError(422, 'Choose a valid gradient card.');
    const name = typeof req.body[`cardVersionName-${surface.key}`] === 'string'
      ? req.body[`cardVersionName-${surface.key}`].trim() : '';
    const { values, errors } = validateGradients(expandGradientSubmission(req.body, res.locals.site.gradients));
    if (!name || name.length > 80) errors[surface.key] = 'Enter a version name of up to 80 characters.';
    if (Object.keys(errors).length) return render(res, {
      ...res.locals.site, gradients: values, [`cardVersionName-${surface.key}`]: name,
    }, errors, 422, '', 'gradients');
    const revision = brandRevision(req.body);
    try {
      await auditable(req, 'site.gradient-version.saved', async session => {
        const latest = await SiteSettings.findById(id, 'revision').session(session);
        if ((latest?.revision ?? 0) !== revision) throw brandConflict();
        const counter = await AccessLock.findOneAndUpdate({ _id: 'gradient-version' }, { $inc: { revision: 1 } },
          { upsert: true, returnDocument: 'after', session }).lean();
        const [saved] = await GradientVersion.create([{
          number: counter.revision, name, surfaceKey: surface.key,
          settings: { [surface.key]: values[surface.key] }, actor: req.user._id,
        }], { session });
        return saved._id;
      });
    } catch (error) {
      if (error.code === 11000) throw brandConflict();
      throw error;
    }
    res.redirect(303, route + '?tab=gradients&saved=gradient-version#gradient-' + surface.key);
  });
  router.post('/settings/gradients/versions/:id/restore', access, superAdmin, guard('STAFF_WRITE'), async (req, res) => {
    const revision = brandRevision(req.body);
    const saved = await GradientVersion.findById(req.params.id).lean();
    if (!saved) throw missingEntry();
    const gradients = resolveGradients(saved.settings);
    try {
      await auditable(req, 'site.gradient-version.restored', async session => {
        if (!await GradientVersion.exists({ _id: saved._id }).session(session)) throw missingEntry();
        const changes = saved.surfaceKey && gradientGroups.some(({ key }) => key === saved.surfaceKey)
          ? { [`gradients.${saved.surfaceKey}`]: gradients[saved.surfaceKey], [`gradientVersionSelections.${saved.surfaceKey}`]: String(saved._id) }
          : { gradients, gradientVersionSelections: Object.fromEntries(gradientGroups.map(({ key }) => [key, String(saved._id)])) };
        const result = await SiteSettings.updateOne({ _id: id, revision }, { $set: changes, $inc: { revision: 1 } }, { upsert: revision === 0, session });
        if (!result.matchedCount && !result.upsertedCount) throw brandConflict();
        return saved._id;
      });
    } catch (error) {
      if (error.code === 11000) throw brandConflict();
      throw error;
    }
    res.redirect(303, route + '?tab=gradients&saved=gradient-version-restored#gradient-versions');
  });
  router.post('/settings/gradients/versions/:id/delete', access, superAdmin, guard('STAFF_WRITE'), async (req, res) => {
    if (req.body.confirm !== 'yes') throw workspaceError(422, 'Confirm that you want to delete the gradient version.');
    await auditable(req, 'site.gradient-version.deleted', async session => {
      const removed = await GradientVersion.findOneAndDelete({ _id: req.params.id }, { session }).lean();
      if (!removed) throw missingEntry();
      return req.params.id;
    });
    res.redirect(303, route + '?tab=gradients&saved=gradient-version-deleted#gradient-versions');
  });
  router.post('/settings/gradients/reset', access, superAdmin, guard('STAFF_WRITE'), async (req, res) => {
    const revision = brandRevision(req.body);
    try {
      const target = await auditable(req, 'site.gradients.reset', async session => {
        const resetGroups = gradientGroups.filter(({ key }) => cleanSurfaceColors[key] || key === 'home-hero');
        const reset = Object.fromEntries(resetGroups.flatMap(({ key, defaults }) => [
          [`gradients.${key}`, defaults], [`gradientVersionSelections.${key}`, null],
        ]));
        const result = await SiteSettings.updateOne({ _id: id, revision }, { $set: reset, $inc: { revision: 1 } }, { upsert: revision === 0, session });
        return result.matchedCount || result.upsertedCount ? id : null;
      });
      if (!target) throw brandConflict();
    } catch (error) {
      if (error.code === 11000) throw brandConflict();
      throw error;
    }
    res.redirect(303, route + '?tab=gradients&saved=gradients-reset');
  });
  router.post('/settings/theme/versions', access, guard('STAFF_WRITE'), async (req, res) => {
    const { values, errors } = validateThemeSettings(req.body);
    const name = typeof req.body.versionName === 'string' ? req.body.versionName.trim() : '';
    if (!name || name.length > 80) errors.versionName = 'Enter a theme version name of up to 80 characters.';
    if (Object.keys(errors).length) return render(res, { ...res.locals.site, ...values, versionName: name }, errors, 422, '', 'theme');
    const revision = brandRevision(req.body);
    try {
      await auditable(req, 'site.theme-version.saved', async (session) => {
        const latest = await SiteSettings.findById(id, 'revision').session(session);
        if ((latest?.revision ?? 0) !== revision) throw brandConflict();
        const counter = await AccessLock.findOneAndUpdate({ _id: 'theme-version' }, { $inc: { revision: 1 } },
          { upsert: true, returnDocument: 'after', session }).lean();
        const [saved] = await ThemeVersion.create([{ number: counter.revision, name, settings: values, actor: req.user._id }], { session });
        return saved._id;
      });
    } catch (error) {
      if (error.code === 11000) throw brandConflict();
      throw error;
    }
    res.redirect(303, route + '?tab=theme&saved=theme-version#theme-versions');
  });
  router.post('/settings/theme/versions/:id/restore', access, guard('STAFF_WRITE'), async (req, res) => {
    const revision = brandRevision(req.body);
    const saved = await ThemeVersion.findById(req.params.id).lean();
    if (!saved) throw missingEntry();
    const restored = Object.fromEntries(themeFields.map((key) => [key, saved.settings?.[key] ?? siteDefaults[key]]));
    try {
      await auditable(req, 'site.theme-version.restored', async (session) => {
        if (!await ThemeVersion.exists({ _id: saved._id }).session(session)) throw missingEntry();
        const result = await SiteSettings.updateOne({ _id: id, revision }, { $set: restored, $inc: { revision: 1 } }, { upsert: revision === 0, session });
        if (!result.matchedCount && !result.upsertedCount) throw brandConflict();
        return saved._id;
      });
    } catch (error) {
      if (error.code === 11000) throw brandConflict();
      throw error;
    }
    res.redirect(303, route + '?tab=theme&saved=theme-restored');
  });
  router.post('/settings/theme/versions/:id/delete', access, guard('STAFF_WRITE'), async (req, res) => {
    if (req.body.confirm !== 'yes') throw workspaceError(422, 'Confirm that you want to delete the theme version.');
    await auditable(req, 'site.theme-version.deleted', async (session) => {
      const removed = await ThemeVersion.findOneAndDelete({ _id: req.params.id }, { session }).lean();
      if (!removed) throw missingEntry();
      return req.params.id;
    });
    res.redirect(303, route + '?tab=theme&saved=theme-deleted#theme-versions');
  });
  for (const kind of ['logo', 'wordmark']) {
    const wordmark = kind === 'wordmark';
    const label = wordmark ? 'text PNG' : 'logo';
    const versionField = kind + 'Version';
    const bytesField = kind + 'Bytes';
    const mediaField = kind + 'Media';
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
      const values = { [versionField]: createHash('sha256').update(bytes).digest('hex') };
      let staged;
      if (cloudMediaEnabled()) {
        req.setTimeout(120_000);
        try { staged = (await stageCloudMedia(Readable.from([bytes]), { filename: kind + '.webp', size: bytes.length, resourceType: 'image', purpose: 'branding' })).mediaAsset; }
        catch (error) { return render(res, res.locals.site, { [kind]: error.publicMessage || 'Cloudinary could not store the image.' }, 503, '', 'logo'); }
        values[mediaField] = staged;
      } else if (allowsLegacyMedia()) values[bytesField] = bytes;
      else return render(res, res.locals.site, { [kind]: mediaUnavailable().publicMessage }, 503, '', 'logo');
      if (wordmark) Object.assign(values, { wordmarkMode: 'image', showSiteName: true });
      let previous;
      try {
        await auditable(req, 'site.' + kind + '.updated', async session => {
          previous = (await SiteSettings.findById(id, mediaField).session(session))?.[mediaField];
          await retainCloudMedia([staged], session);
          await SiteSettings.updateOne({ _id: id }, { $set: values, $unset: { [staged ? bytesField : mediaField]: '' }, $inc: { revision: 1 } }, { upsert: true, session });
          await queueCloudMedia([previous], session);
          return id;
        });
      } finally { await discardCloudMedia([staged, previous]); }
      res.redirect(303, route + '?tab=logo&saved=logo');
    });
    router.post('/settings/' + kind + '/remove', access, guard('UPLOAD'), async (req, res) => {
      if (req.body.confirm !== 'yes') return render(res, res.locals.site, { [kind]: 'Confirm that you want to remove the current ' + label + '.' }, 422, '', 'logo');
      let previous;
      await auditable(req, 'site.' + kind + '.removed', async session => {
        previous = (await SiteSettings.findById(id, mediaField).session(session))?.[mediaField];
        const change = { $unset: { [versionField]: '', [bytesField]: '', [mediaField]: '' }, $inc: { revision: 1 } };
        if (wordmark) change.$set = { wordmarkMode: 'text' };
        const result = await SiteSettings.updateOne({ _id: id, [versionField]: { $type: 'string' } }, change, { session });
        if (result.modifiedCount) await queueCloudMedia([previous], session);
        return result.modifiedCount ? id : null;
      });
      await discardCloudMedia([previous]);
      res.redirect(303, route + '?tab=logo&saved=logo');
    });
  }
}
