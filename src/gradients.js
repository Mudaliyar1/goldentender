export const cleanCardColors = {
  'tender-card': '#FFFFFF', 'tender-summary': '#F2F3F5',
  testimonial: '#FFFFFF', 'pricing-card': '#FFFFFF',
  'service-card': '#FFFFFF', 'info-card': '#FFFFFF',
};

// Restoring clean backgrounds includes the public hero sections.
export const cleanSurfaceColors = {
  ...cleanCardColors,
  'home-hero': '#FFFFFF', 'services-hero': '#FFFFFF', 'about-hero': '#FFFFFF',
  'help-hero': '#FFFFFF', 'contact-hero': '#FFFFFF', 'pricing-hero': '#FFFFFF',
  'search-hero': '#FFFFFF', 'tender-hero': '#FFFFFF', 'content-hero': '#FFFFFF',
};

const definition = (key, title, description, start, end, angle = 135, dark = false) => ({
  key, title, description, dark,
  defaults: cleanSurfaceColors[key]
    ? { type: 'solid', start: cleanSurfaceColors[key], end: cleanSurfaceColors[key], angle }
    : { type: 'linear', start, end, angle },
});

export const gradientGroups = [
  definition('home-hero', 'Homepage hero', 'Main search and welcome section.', '#FFFFFF', '#FFEBBF'),
  definition('services-hero', 'Services hero', 'Services page introduction.', '#FFFFFF', '#FFEBBF'),
  definition('about-hero', 'About hero', 'About us page introduction.', '#FFFFFF', '#FFEBBF'),
  definition('help-hero', 'Help hero', 'Help and FAQ page introduction.', '#FFFFFF', '#FFEBBF'),
  definition('contact-hero', 'Contact and callback hero', 'Contact, callback and site map introductions.', '#FFFFFF', '#FFEBBF'),
  definition('pricing-hero', 'Pricing hero', 'Pricing page introduction.', '#FFFFFF', '#FFEBBF'),
  definition('search-hero', 'Tender search hero', 'Tender search and browse page introductions.', '#FFFFFF', '#FFEBBF'),
  definition('tender-hero', 'Tender detail hero', 'Tender notice title and issuing authority.', '#FFFFFF', '#FFEBBF'),
  definition('content-hero', 'Information page hero', 'Published information and policy page titles.', '#FFFFFF', '#FFEBBF'),
  definition('tender-card', 'Tender cards', 'Tender listing titles and the tender detail header.', '#FFFFFF', '#F8F9FA'),
  definition('tender-summary', 'Tender summary strip', 'Tender value, location and closing dates.', '#F5F6F8', '#ECEFF2', 110),
  definition('testimonial', 'Testimonials', 'Customer testimonial cards.', '#FFFFFF', '#F3F5F7'),
  definition('pricing-card', 'Pricing packages', 'Public and staff pricing package cards.', '#FFFFFF', '#F3F5F7'),
  definition('service-card', 'Services and about cards', 'Service offerings, mission and team cards.', '#FFFFFF', '#F3F5F7'),
  definition('info-card', 'Statistics and information cards', 'Homepage statistics, categories, steps, support and information cards.', '#FFFFFF', '#F3F5F7'),
  definition('forms', 'Search and form panels', 'Search header, account, sign-in and enquiry forms.', '#FFFFFF', '#F8F9FA'),
  definition('callout', 'Call-to-action panels', 'Dark support and free callback banners.', '#252525', '#363D44', 115, true),
];

const types = ['linear', 'radial', 'solid', 'glass'];
const glassDefaults = { blur: 16, opacity: 72, shine: 35 };
const bounded = (value, max, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= max ? n : null;
};
const hex = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toUpperCase() : '';
const angle = value => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d{1,3}$/.test(value))) return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 && number <= 360 ? number : null;
};

const legacyHeroEnds = {
  'home-hero': '#EDF2F6', 'services-hero': '#F1F4F7', 'about-hero': '#F1F4F7',
  'help-hero': '#F1F4F7', 'contact-hero': '#F1F4F7', 'pricing-hero': '#F1F4F7',
  'search-hero': '#F1F4F7', 'tender-hero': '#F8F9FA', 'content-hero': '#F1F4F7',
};

export function resolveGradients(stored = {}) {
  return Object.fromEntries(gradientGroups.map(({ key, defaults }) => {
    const saved = stored?.[key];
    // Replace the original neutral hero defaults with the Golden Tender finish.
    // Custom colors and other gradient styles remain untouched.
    const legacyHero = legacyHeroEnds[key] && saved?.type === 'linear'
      && hex(saved.start) === '#FFFFFF' && hex(saved.end) === legacyHeroEnds[key]
      && (angle(saved.angle) ?? 135) === 135;
    const previousGoldDefault = key.endsWith('-hero') && saved?.type === 'linear'
      && hex(saved.start) === '#FFFFFF' && hex(saved.end) === '#FFEBBF'
      && (angle(saved.angle) ?? 135) === 135;
    const value = legacyHero || previousGoldDefault ? defaults : saved;
    return [key, {
      type: types.includes(value?.type) ? value.type : defaults.type,
      start: hex(value?.start) || defaults.start,
      end: hex(value?.end) || defaults.end,
      angle: angle(value?.angle) ?? defaults.angle,
      blur: bounded(value?.blur, 40, glassDefaults.blur) ?? glassDefaults.blur,
      opacity: bounded(value?.opacity, 100, glassDefaults.opacity) ?? glassDefaults.opacity,
      shine: bounded(value?.shine, 100, glassDefaults.shine) ?? glassDefaults.shine,
    }];
  }));
}

export function gradientCss(value) {
  // The inputs come exclusively from resolveGradients or validated form data.
  if (value.type === 'glass') {
    const alpha = Math.round(value.opacity * 2.55).toString(16).padStart(2, '0');
    const shine = (value.shine / 100).toFixed(2);
    const soft = (value.shine / 250).toFixed(2);
    return `linear-gradient(125deg, transparent 12%, rgb(255 255 255 / ${shine}) 24%, transparent 39%), radial-gradient(ellipse at 95% 0%, rgb(167 211 255 / ${soft}), transparent 55%), radial-gradient(ellipse at 0% 100%, rgb(255 205 134 / ${soft}), transparent 50%), linear-gradient(${value.angle}deg, ${value.start}${alpha}, ${value.end}${alpha})`;
  }
  if (value.type === 'solid') return `linear-gradient(${value.start}, ${value.start})`;
  if (value.type === 'radial') return `radial-gradient(ellipse at center, ${value.start}, ${value.end})`;
  return `linear-gradient(${value.angle}deg, ${value.start}, ${value.end})`;
}

export function validateGradients(body) {
  const errors = {}, values = {};
  for (const { key, title, defaults } of gradientGroups) {
    const type = body[`${key}-type`], start = hex(body[`${key}-start`]);
    const end = hex(body[`${key}-end`]), direction = angle(body[`${key}-angle`]);
    const blur = bounded(body[`${key}-blur`], 40, glassDefaults.blur);
    const opacity = bounded(body[`${key}-opacity`], 100, glassDefaults.opacity);
    const shine = bounded(body[`${key}-shine`], 100, glassDefaults.shine);
    if (!types.includes(type) || !start || !end || direction === null || blur === null || opacity === null || shine === null) errors[key] = `Choose a valid style, two six-digit hex colors and a direction from 0 to 360° for ${title.toLowerCase()}.`;
    values[key] = { type: types.includes(type) ? type : defaults.type, start: start || defaults.start, end: end || defaults.end, angle: direction ?? defaults.angle, blur: blur ?? glassDefaults.blur, opacity: opacity ?? glassDefaults.opacity, shine: shine ?? glassDefaults.shine };
  }
  return { values, errors };
}


export const glassSurfaceSelectors = {
  'home-hero': '.home-hero',
  'services-hero': '.services-hero',
  'about-hero': '.about-hero',
  'help-hero': '.help-hero',
  'contact-hero': '.contact-hero',
  'pricing-hero': '.pricing-hero',
  'search-hero': '.search-heading',
  'tender-hero': '.notice-header',
  'content-hero': '.public-content-hero',
  'tender-card': '.tender-card-content',
  'tender-summary': '.tender-card, .notice-summary-strip',
  testimonial: '.home-testimonial',
  'pricing-card': '.pricing-card',
  'service-card': '.about-mission-card, .about-offer-card, .service-card',
  'info-card': '.home-stats-card, .home-directory, .home-step-card, .notice-sidebar, .sitemap-card, .help-question[open] summary, .help-support, .contact-info-card, .contact-confirmation-card, .contact-map-title',
  forms: '.customer-account .account-section, .auth-intro, .auth-layout .form-page, .contact-form-card',
  callout: '.home-support, .services-contact',
};
