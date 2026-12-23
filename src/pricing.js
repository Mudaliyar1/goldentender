import { z } from 'zod';
import { Content } from './db.js';
import { slugify } from './tenders.js';
import { auditable, workspaceError } from './workspace-data.js';

export const pricingSlug = 'website-pricing';

export const pricingDefaults = {
  heading: 'Tender plans built for Indian bidders',
  intro: 'Pick a package that matches your business, share client contact details, and upload a payment screenshot or receipt photo so our team can verify and activate access.',
  paymentInstructions: 'Online payment gateway checkout is not enabled. Transfer the plan amount via UPI or bank transfer using the official details shared by our team, then capture or upload the payment confirmation image below.',
  plans: [
    {
      id: 'basic-discovery',
      name: 'Basic Discovery',
      priceMinor: 299900,
      duration: '3 Months',
      badge: '',
      description: 'Essential tender alerts and search access for growing contractors.',
      featuresText: 'Full access to live tender search\nFilter by state, city, dept & category\nSave tender watchlists\nDaily email alerts for saved searches',
      active: true,
    },
    {
      id: 'msme-bid-support',
      name: 'MSME Bid Support',
      priceMinor: 799900,
      duration: '6 Months',
      badge: 'Popular',
      description: 'Hands-on compliance checks and bid preparation assistance.',
      featuresText: 'Everything in Basic Discovery\nTender eligibility & document checklist review\nEMD & Bank Guarantee documentation guidance\nTechnical & commercial bid preparation support',
      active: true,
    },
    {
      id: 'enterprise-desk',
      name: 'Enterprise Desk',
      priceMinor: 1499900,
      duration: '1 Year',
      badge: 'Best value',
      description: 'Dedicated procurement support and full-year bidding coordination.',
      featuresText: 'Everything in MSME Bid Support\nPriority callback & submission tracking\nMulti-state & multi-category coverage\nDedicated account review',
      active: true,
    },
  ],
};

const text = (label, max, required = false) => z.string().trim()
  .min(required ? 1 : 0, `Enter ${label}.`).max(max, `Use up to ${max} characters for ${label}.`);

const planInputSchema = z.object({
  id: z.string().trim().max(80).optional(),
  name: text('a package name', 80, true),
  price: z.coerce.number().min(0, 'Enter a valid price in INR (0 or higher).').max(10_000_000, 'Price must be at most ₹1,00,00,000.'),
  duration: text('a duration (e.g. 6 Months)', 60, true),
  badge: text('a highlight badge', 40),
  gstMode: z.enum(['none', 'included', 'excluded']),
  gstRate: z.string().trim().refine(value => !value || (/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) && Number.isFinite(Number(value))), 'Enter a valid non-negative GST percentage.'),
  description: text('a short description', 300),
  featuresText: text('package features (one per line)', 3000, true),
  active: z.boolean(),
});

const pricingSchema = z.object({
  heading: text('a page heading', 120, true),
  intro: text('an introduction', 500, true),
  paymentInstructions: text('payment instructions', 1200),
  plans: z.array(planInputSchema).min(1, 'Add at least one pricing package.'),
});

const stringValue = (value) => typeof value === 'string' ? value : '';
const listValue = (value) => value === undefined ? [] : Array.isArray(value) ? value : [value];

export function formatInrPrice(priceMinor) {
  if (!Number.isFinite(Number(priceMinor))) return '—';
  const amount = Number(priceMinor) / 100;
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: Number(priceMinor) % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

export function planFeatures(featuresText = '') {
  return String(featuresText || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export function formatGstLabel(plan) {
  if (!['included', 'excluded'].includes(plan?.gstMode)) return '';
  const rate = plan.gstRate == null ? '' : `${plan.gstRate}% `;
  return `${rate}GST ${plan.gstMode}`;
}

function pageInput(body) {
  const names = listValue(body.cardTitle);
  const prices = listValue(body.cardPrice);
  const durations = listValue(body.cardDuration);
  const badges = listValue(body.cardBadge);
  const descriptions = listValue(body.cardDescription);
  const features = listValue(body.cardFeaturesText);
  const ids = listValue(body.cardId);
  const actives = listValue(body.cardActive);
  const gstModes = body.cardGstMode === undefined ? names.map(() => 'none') : listValue(body.cardGstMode);
  const gstRates = body.cardGstRate === undefined ? names.map(() => '') : listValue(body.cardGstRate);
  const lists = [names, prices, durations, badges, descriptions, features, gstModes, gstRates];
  const plans = Array.from({ length: names.length }, (_, i) => ({
    id: stringValue(ids[i]),
    name: stringValue(names[i]),
    price: stringValue(prices[i]),
    duration: stringValue(durations[i]),
    badge: stringValue(badges[i]),
    gstMode: stringValue(gstModes[i]),
    gstRate: stringValue(gstRates[i]),
    description: stringValue(descriptions[i]),
    featuresText: stringValue(features[i]),
    active: actives[i] !== '0',
  }));
  const values = {
    heading: stringValue(body.heading),
    intro: stringValue(body.intro),
    paymentInstructions: stringValue(body.paymentInstructions),
    plans,
  };
  const malformed = lists.some((list) => list.length !== names.length || list.some((value) => typeof value !== 'string'));
  return { values, malformed };
}

function normalizePlans(rawPlans) {
  const used = new Set();
  return rawPlans.map((plan) => {
    const base = slugify(plan.id || plan.name) || 'plan';
    let id = base;
    let suffix = 2;
    while (used.has(id)) id = `${base}-${suffix++}`;
    used.add(id);
    return {
      id,
      name: plan.name,
      priceMinor: Math.round(plan.price * 100),
      duration: plan.duration,
      badge: plan.badge || '',
      gstMode: plan.gstMode,
      gstRate: plan.gstRate !== '' ? Number(plan.gstRate) : null,
      description: plan.description || '',
      featuresText: plan.featuresText,
      active: Boolean(plan.active),
    };
  });
}

function editorViewPlans(plans = []) {
  return plans.map((plan) => ({
    ...plan,
    price: plan.priceMinor != null ? (plan.priceMinor / 100).toString() : (plan.price ?? ''),
  }));
}

export async function readPricing() {
  const record = await Content.findOne({ slug: pricingSlug, publishedAt: { $ne: null } }, 'servicePublished').lean();
  const data = record?.servicePublished ? { ...pricingDefaults, ...record.servicePublished } : pricingDefaults;
  return {
    ...data,
    plans: (Array.isArray(data.plans) ? data.plans : pricingDefaults.plans).map((plan) => ({
      ...plan,
      priceLabel: formatInrPrice(plan.priceMinor),
      gstLabel: formatGstLabel(plan),
      features: planFeatures(plan.featuresText),
    })),
  };
}

export function findActivePlan(pricing, planId) {
  return (pricing?.plans || []).find((plan) => plan.active !== false && plan.id === planId) || null;
}

export async function loadPricingState() {
  const record = await Content.findOne({ slug: pricingSlug }, 'serviceDraft servicePublished serviceRevision publishedAt').lean();
  const raw = record?.serviceDraft || record?.servicePublished || pricingDefaults;
  return {
    record,
    values: {
      heading: raw.heading || pricingDefaults.heading,
      intro: raw.intro || pricingDefaults.intro,
      paymentInstructions: raw.paymentInstructions ?? pricingDefaults.paymentInstructions,
      cards: editorViewPlans(raw.plans || pricingDefaults.plans),
    },
    revision: record?.serviceRevision || 0,
    publishedAt: record?.publishedAt,
  };
}

export async function savePricingState(req) {
  const record = await Content.findOne({ slug: pricingSlug }, 'serviceDraft servicePublished serviceRevision publishedAt').lean();
  const { values, malformed } = pageInput(req.body);
  const validation = pricingSchema.safeParse(values);
  if (malformed || !validation.success || !['save', 'publish'].includes(req.body.action)) {
    const error = malformed ? 'Pricing plan fields are incomplete. Reload the editor and try again.'
      : !validation.success ? validation.error.issues[0].message : 'Choose Save draft or Publish.';
    return {
      ok: false,
      error,
      state: {
        record,
        values: { ...values, cards: values.plans },
        revision: record?.serviceRevision || 0,
        publishedAt: record?.publishedAt,
      },
    };
  }
  const revision = typeof req.body.revision === 'string' && /^\d{1,12}$/.test(req.body.revision) ? Number(req.body.revision) : -1;
  if (revision !== (record?.serviceRevision || 0)) throw workspaceError(409, 'Pricing plans changed. Reload the editor before saving again.');
  const page = {
    heading: validation.data.heading,
    intro: validation.data.intro,
    paymentInstructions: validation.data.paymentInstructions,
    plans: normalizePlans(validation.data.plans),
  };
  const publishing = req.body.action === 'publish';
  try {
    const saved = await auditable(req, publishing ? 'pricing.published' : 'pricing.draft-saved', async (session) => {
      const data = { slug: pricingSlug, isCustom: false, draftTitle: page.heading, draftBody: page.intro, serviceDraft: page };
      if (publishing) Object.assign(data, { title: page.heading, body: page.intro, servicePublished: page, publishedAt: new Date() });
      const filter = record && record.serviceRevision === undefined
        ? { slug: pricingSlug, serviceRevision: { $exists: false } } : { slug: pricingSlug, serviceRevision: revision };
      const result = await Content.updateOne(filter, { $set: data, $inc: { serviceRevision: 1 } }, { upsert: !record, session });
      return result.matchedCount || result.upsertedCount ? pricingSlug : null;
    });
    if (!saved) throw workspaceError(409, 'Pricing plans changed. Reload the editor before saving again.');
  } catch (error) {
    if (error.code === 11000) throw workspaceError(409, 'Pricing plans changed. Reload the editor before saving again.');
    throw error;
  }
  return { ok: true, publishing };
}
