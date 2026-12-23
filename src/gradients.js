const definition = (key, title, description, start, end, angle = 135, dark = false) => ({
  key, title, description, dark, defaults: { type: 'linear', start, end, angle },
});

export const gradientGroups = [
  definition('home-hero', 'Homepage hero', 'Main search and welcome section.', '#FFFFFF', '#EDF2F6'),
  definition('services-hero', 'Services hero', 'Services page introduction.', '#FFFFFF', '#F1F4F7'),
  definition('about-hero', 'About hero', 'About us page introduction.', '#FFFFFF', '#F1F4F7'),
  definition('help-hero', 'Help hero', 'Help and FAQ page introduction.', '#FFFFFF', '#F1F4F7'),
  definition('contact-hero', 'Contact and callback hero', 'Contact, callback and site map introductions.', '#FFFFFF', '#F1F4F7'),
  definition('pricing-hero', 'Pricing hero', 'Pricing page introduction.', '#FFFFFF', '#F1F4F7'),
  definition('tender-card', 'Tender cards', 'Tender listing titles and the tender detail header.', '#FFFFFF', '#F8F9FA'),
  definition('tender-summary', 'Tender summary strip', 'Tender value, location and closing dates.', '#F5F6F8', '#ECEFF2', 110),
  definition('testimonial', 'Testimonials', 'Customer testimonial cards.', '#FFFFFF', '#F3F5F7'),
  definition('pricing-card', 'Pricing packages', 'Public and staff pricing package cards.', '#FFFFFF', '#F3F5F7'),
  definition('service-card', 'Services and about cards', 'Service offerings, mission and team cards.', '#FFFFFF', '#F3F5F7'),
  definition('info-card', 'Statistics and information cards', 'Homepage statistics, categories, steps, support and information cards.', '#FFFFFF', '#F3F5F7'),
  definition('forms', 'Search and form panels', 'Search header, account, sign-in and enquiry forms.', '#FFFFFF', '#F8F9FA'),
  definition('callout', 'Call-to-action panels', 'Dark support and free callback banners.', '#252525', '#363D44', 115, true),
];

const types = ['linear', 'radial', 'solid'];
const hex = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toUpperCase() : '';
const angle = value => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d{1,3}$/.test(value))) return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 && number <= 360 ? number : null;
};

export function resolveGradients(stored = {}) {
  return Object.fromEntries(gradientGroups.map(({ key, defaults }) => {
    const value = stored?.[key];
    return [key, {
      type: types.includes(value?.type) ? value.type : defaults.type,
      start: hex(value?.start) || defaults.start,
      end: hex(value?.end) || defaults.end,
      angle: angle(value?.angle) ?? defaults.angle,
    }];
  }));
}

export function gradientCss(value) {
  // The inputs come exclusively from resolveGradients or validated form data.
  if (value.type === 'solid') return `linear-gradient(${value.start}, ${value.start})`;
  if (value.type === 'radial') return `radial-gradient(ellipse at center, ${value.start}, ${value.end})`;
  return `linear-gradient(${value.angle}deg, ${value.start}, ${value.end})`;
}

export function validateGradients(body) {
  const errors = {}, values = {};
  for (const { key, title, defaults } of gradientGroups) {
    const type = body[`${key}-type`], start = hex(body[`${key}-start`]);
    const end = hex(body[`${key}-end`]), direction = angle(body[`${key}-angle`]);
    if (!types.includes(type) || !start || !end || direction === null) errors[key] = `Choose a valid style, two six-digit hex colors and a direction from 0 to 360° for ${title.toLowerCase()}.`;
    values[key] = { type: types.includes(type) ? type : defaults.type, start: start || defaults.start, end: end || defaults.end, angle: direction ?? defaults.angle };
  }
  return { values, errors };
}
