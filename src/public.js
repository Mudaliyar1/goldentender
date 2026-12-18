import { Router } from 'express';
import { z } from 'zod';
import { Attachment, Content, Directory, Enquiry, Tender } from './db.js';
import { contentTitles } from './admin.js';
import { emailField, nameField } from './auth.js';
import { objectId } from './security.js';
import { guard } from './traffic.js';
import { directoryKinds, findTenders, listFields, publicFields, publicNotice, publicTender, redactReference, slugify, statuses, textFilters, urlSafe } from './tenders.js';
import { attachmentFields, sendAttachment } from './attachments.js';
import { createSeo, geoMeta, indexableKinds, landingLink, parentKind, seoFilter } from './seo.js';

const browseLabels = { state: 'States', city: 'Cities and districts', dept: 'Departments', category: 'Categories',
  subcategory: 'Subcategories', authority: 'Issuing authorities', source: 'Sources' };
const homeDirectory = ['state', 'category', 'authority'];
const childKind = { state: 'city', category: 'subcategory' };
const homeCrumb = { href: '/', name: 'Home' };
const browseCrumb = { href: '/browse', name: 'Browse tenders' };
const tenderCrumb = { href: '/tenders', name: 'Tenders' };
const kindCrumb = (kind) => ({ href: `/browse/${kind}`, name: browseLabels[kind] });
const todayInIndia = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Kolkata' });
const missing = (res) => res.status(404).page('message', { title: 'Page not found', message: 'This page may have moved or the address may be incorrect.',
  link: { href: '/tenders', text: 'Find tenders' } });
const contentDefaults = {
  about: 'Find and research tender notices in India. Each published notice links to its official source. The issuing authority manages bid submissions.',
  help: 'Learn how to find a tender, read its notice and check the official submission details.',
};
const guides = [
  { title: 'Find a tender', text: 'Use the keyword search for a notice title or reference number. Browse by state or category, then narrow the results with the available filters.', href: '/tenders', link: 'Search published tenders' },
  { title: 'Read the notice fields', text: 'Use the public reference to find a notice on Golden Tender. Open the official source for the authority’s submission instructions. Estimated value, earnest money deposit and document fees are shown separately when provided.' },
  { title: 'Check amendments and deadlines', text: 'Always verify the official notice on the issuing authority portal for corrigenda, amendments, revised closing deadlines and submission instructions before bidding. Dates include time and IST time zone when supplied by the source.', href: 'https://eprocure.gov.in/cppp/', link: 'Central Public Procurement Portal' },
  { title: 'Save a search', text: 'Sign in to save a set of filters. Enable email alerts in your account to receive matching published notices.', href: '/login', link: 'Sign in to save searches' },
];

async function browseGroup(kind, limit, visibility) {
  const field = directoryKinds[kind];
  return Tender.aggregate([
    { $match: { ...visibility, [field]: { $type: 'string', $ne: '' } } },
    { $group: { _id: `$${field}`, count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }, { $limit: limit },
  ]).option({ maxTimeMS: 3000 });
}
async function directories(kinds, limit, visibility) {
  return Promise.all(kinds.map(async (kind) => {
    const values = await browseGroup(kind, limit, visibility);
    const records = await Directory.find({ kind, deletedAt: null, name: { $in: values.map((value) => value._id) },
      ...(visibility[parentKind[kind]] ? { $or: [{ parent: visibility[parentKind[kind]] }, { parent: null }, { parent: '' }] } : {}),
    }, 'slug name parent').lean();
    const registered = new Map(records.map((record) => [record.name, record]));
    return { kind, label: browseLabels[kind], values: values.map(({ _id: name, count }) => ({
      name, count, slug: registered.get(name)?.slug || null, parent: registered.get(name)?.parent,
    })) };
  }));
}

function landingScope(record) {
  const field = directoryKinds[record.kind] || record.kind;
  const parent = parentKind[record.kind];
  const parentField = parent ? directoryKinds[parent] || parent : null;
  return { [field]: record.name, ...(parentField && record.parent ? { [parentField]: record.parent } : {}) };
}

async function noticeBrowseLinks(tender) {
  const keys = indexableKinds.filter((kind) => tender[directoryKinds[kind] || kind]);
  if (!keys.length) return [];
  const rows = await Directory.find({
    deletedAt: null, $or: keys.map((kind) => ({ kind, name: tender[directoryKinds[kind] || kind] })),
  }, 'kind name slug parent').lean();
  return keys.flatMap((kind) => rows.filter((row) => row.kind === kind
    && (!row.parent || row.parent === tender[parentKind[kind]])).map(landingLink));
}

const optionOrder = new Intl.Collator('en-IN', { numeric: true });
async function searchOptions(scope, fixed = {}) {
  const fields = [...Object.keys(textFilters), 'status'].filter((field) => !Object.hasOwn(fixed, field));
  const entries = await Promise.all(fields.map(async (field) => {
    const condition = field === 'status' ? { $in: statuses } : { $type: 'string', $ne: '' };
    const values = await Tender.distinct(field, { ...scope, ...fixed, [field]: condition }).maxTimeMS(3000);
    return [field, values.sort(optionOrder.compare)];
  }));
  return Object.fromEntries(entries);
}

export function publicRouter(config) {
  const router = Router();
  const visibility = config.production ? seoFilter : publicTender;
  const seo = createSeo(config, Object.keys(contentTitles));
  const indexed = (req) => !req.query || Object.keys(req.query).length === 0;
  router.get('/', async (_req, res) => {
    const todayIst = todayInIndia.format(new Date());
    const [notices, groups, totalCount, openCount, activeClosingCount] = await Promise.all([
      Tender.find(visibility, listFields).sort({ publishedAt: -1, _id: -1 }).limit(6).lean(),
      directories(homeDirectory, 5, visibility),
      Tender.countDocuments(visibility).maxTimeMS(3000),
      Tender.countDocuments({ ...visibility, status: 'open' }).maxTimeMS(3000),
      Tender.countDocuments({ ...visibility, status: 'open', closingDay: { $gte: todayIst } }).maxTimeMS(3000),
    ]);
    res.page('home', { title: 'Find tenders in India', description: 'Search Indian tender notices by keyword, reference, location or issuing authority.',
      canonical: '/', index: true, notices: notices.map(publicNotice), groups, stats: { totalCount, openCount, activeClosingCount }, section: 'home' });
  });
  router.get('/tenders', guard('SEARCH'), async (req, res) => {
    const [results, options] = await Promise.all([
      findTenders(req.query, config.searchMode, {}, !config.production), searchOptions(visibility),
    ]);
    res.page('search', { title: 'Tender search', description: 'Browse published tender notices and filter by location, authority, category and closing date.',
      canonical: '/tenders', index: indexed(req), section: 'tenders', results, options, heading: 'Find tenders', path: '/tenders', fixed: {},
      breadcrumbs: [homeCrumb, tenderCrumb], browseLinks: ['state', 'city', 'category', 'authority'].map(kindCrumb),
      jsonLd: {
        '@type': 'CollectionPage',
        name: 'Indian Tender Search',
        description: 'Search and filter published public procurement notices across India.',
        spatialCoverage: { '@type': 'Country', name: 'India' },
      } });
  });
  router.get('/tenders/:slug', async (req, res) => {
    if (!/^[a-z0-9-]{1,110}$/.test(req.params.slug)) return missing(res);
    const record = await Tender.findOne({ ...visibility, slug: req.params.slug }, publicFields).lean();
    if (!record) return missing(res);
    const tender = publicNotice(record);
    const [attachments, browseLinks] = await Promise.all([
      Attachment.find({ tender: tender._id, scan: 'clean', released: true }, attachmentFields).limit(100).lean(),
      noticeBrowseLinks(record),
    ]);
    const canonical = `/tenders/${tender.slug}`;
    const location = [tender.city, tender.state].filter(Boolean).join(', ') || 'India';
    const description = tender.summary?.slice(0, 155) || `${tender.title}. ${tender.authority || 'Tender notice'} with key dates and tender details.`.slice(0, 165);
    const service = {
      '@type': 'GovernmentService',
      name: tender.title,
      serviceType: [tender.category, tender.subcategory].filter(Boolean).join(' / ') || 'Public procurement tender',
      areaServed: {
        '@type': 'Place',
        name: location,
        address: {
          '@type': 'PostalAddress',
          ...(tender.city ? { addressLocality: tender.city } : {}),
          ...(tender.state ? { addressRegion: tender.state } : {}),
          addressCountry: 'IN',
        },
      },
      ...(tender.authority ? { provider: { '@type': 'Organization', name: tender.authority } } : {}),
    };
    res.page('detail', { title: tender.title, description,
      canonical, ogType: 'article', geo: geoMeta({ state: tender.state, city: tender.city }),
      index: !tender.demo && indexed(req), section: 'tenders', tender, browseLinks,
      attachments: attachments.map(doc => ({ ...doc, label: redactReference(doc.label, record), filename: redactReference(doc.filename, record) })),
      breadcrumbs: [homeCrumb, tenderCrumb, { href: canonical, name: tender.publicReference || 'Tender notice' }],
      jsonLd: {
        '@type': 'WebPage',
        name: tender.title,
        description,
        ...(tender.publishedAt ? { datePublished: tender.publishedAt.toISOString() } : {}),
        ...(tender.updatedAt ? { dateModified: tender.updatedAt.toISOString() } : {}),
        ...(tender.closingDate ? { expires: tender.closingDate } : {}),
        ...(tender.publicReference ? { identifier: tender.publicReference } : {}),
        spatialCoverage: service.areaServed,
        mainEntity: service,
      } });
  });
  router.get('/tenders/:slug/documents/:id', async (req, res) => {
    if (!objectId(req.params.id)) return missing(res);
    const notice = await Tender.findOne({ ...visibility, slug: req.params.slug }, '_id reference referenceHistory publicReference').lean();
    if (!notice) return missing(res);
    const document = await Attachment.findOne({ _id: req.params.id, tender: notice._id, scan: 'clean', released: true }).select('+bytes');
    if (!document) return missing(res);
    document.filename = redactReference(document.filename, notice);
    return sendAttachment(res, document);
  });
  router.get('/browse', async (req, res) => res.page('browse', { title: 'Browse tenders', section: 'browse',
    description: 'Find notices by state, city, category, issuing authority or source.', canonical: '/browse', index: indexed(req),
    breadcrumbs: [homeCrumb, browseCrumb], groups: await directories(Object.keys(directoryKinds), 16, visibility) }));
  router.get('/browse/:kind', async (req, res) => {
    const { kind } = req.params;
    if (!Object.hasOwn(directoryKinds, kind)) return missing(res);
    const groups = await directories(kind === 'category' ? [kind, 'subcategory'] : [kind], 200, visibility);
    const eligible = await seo.hasDirectory(kind);
    res.page('browse', { title: `${browseLabels[kind]} with published tenders`, section: 'browse', groups,
      description: `Browse ${browseLabels[kind].toLowerCase()} with published tenders and open a listing to see the available notices.`,
      breadcrumbs: [homeCrumb, browseCrumb, kindCrumb(kind)], index: indexed(req) && eligible, canonical: `/browse/${kind}` });
  });
  router.get('/browse/:kind/:slug', guard('SEARCH'), async (req, res) => {
    const { kind, slug } = req.params;
    if (!Object.hasOwn(directoryKinds, kind) || !slug || slugify(slug) !== slug) return missing(res);
    const record = await Directory.findOne({ kind, slug, deletedAt: null }, 'kind name slug parent url').lean();
    if (!record) return missing(res);
    const fixed = landingScope(record);
    const parent = parentKind[kind];
    const related = childKind[kind] || (parent && record.parent ? kind : null);
    const relatedScope = childKind[kind] ? fixed : { [parent]: record.parent };
    const [results, options, parentRecord, groups, confirmedCount] = await Promise.all([
      findTenders(req.query, config.searchMode, fixed, !config.production), searchOptions(visibility, fixed),
      parent && record.parent ? Directory.findOne({ kind: parent, name: record.parent, deletedAt: null }, 'kind name slug').lean() : null,
      related ? directories([related], 12, { ...visibility, ...relatedScope }) : [],
      config.indexing && indexed(req) && indexableKinds.includes(kind) ? Tender.countDocuments({ ...seoFilter, ...fixed }).maxTimeMS(3000) : 0,
    ]);
    if (related === kind) groups[0].values = groups[0].values.filter((value) => value.name !== record.name);
    const path = landingLink(record).href;
    const heading = kind === 'authority' ? `Tenders from ${record.name}` : ['dept', 'category', 'subcategory'].includes(kind) ? `${record.name} tenders` : `Tenders in ${record.name}`;
    const location = parentRecord ? `${record.name}, ${parentRecord.name}` : record.name;
    const pageDescription = `${heading}${location !== record.name ? ` (${location})` : ''}. Compare published notices, closing dates and source links.`;
    const geo = geoMeta({
      state: kind === 'state' ? record.name : kind === 'city' ? record.parent || '' : '',
      city: kind === 'city' ? record.name : '',
    });
    res.page('search', { title: heading, heading, path, index: confirmedCount >= 3, canonical: path, geo,
      description: pageDescription,
      breadcrumbs: [homeCrumb, browseCrumb, parentRecord ? landingLink(parentRecord) : kindCrumb(kind), landingLink(record)],
      landing: { groups, officialUrl: kind === 'authority' && urlSafe(record.url) ? record.url : '',
        upcoming: `${path}?status=open&closingFrom=${todayInIndia.format(new Date())}&sort=closing-soon` },
      jsonLd: {
        '@type': 'CollectionPage',
        name: heading,
        description: pageDescription,
        ...(kind === 'state' || kind === 'city' ? { spatialCoverage: { '@type': 'Place', name: geo.placename } } : {}),
        mainEntity: {
          '@type': 'ItemList',
          numberOfItems: results.total,
          itemListElement: results.items.slice(0, 10).map((item, position) => ({
            '@type': 'ListItem',
            position: position + 1,
            url: `${config.origin}/tenders/${item.slug}`,
            name: item.title,
          })),
        },
      },
      section: 'browse', results, options, fixed });
  });

  for (const [slug, title] of Object.entries(contentTitles)) {
    router.get(`/${slug}`, async (req, res) => {
      const content = await Content.findOne({ slug, publishedAt: { $ne: null } }, 'title body').lean();
      const body = content?.body || contentDefaults[slug] || 'This policy is awaiting approval and publication.';
      res.page('content', { title: content?.title || title, index: indexed(req) && Boolean(content || contentDefaults[slug]), canonical: `/${slug}`,
        description: body.replace(/\s+/g, ' ').slice(0, 160), breadcrumbs: [homeCrumb, { href: `/${slug}`, name: title }],
        section: slug === 'help' ? 'help' : '', body, guides: slug === 'help' ? guides : [],
        jsonLd: slug === 'help'
          ? {
            '@type': 'FAQPage',
            name: content?.title || title,
            mainEntity: guides.map((item) => ({
              '@type': 'Question',
              name: item.title,
              acceptedAnswer: { '@type': 'Answer', text: item.text },
            })),
          }
          : null });
    });
  }
  for (const kind of ['contact', 'callback']) {
    const callback = kind === 'callback';
    const form = (res) => ({ title: callback ? 'Request a callback' : `Contact ${res.locals.site.siteName}`,
      canonical: `/${kind}`, description: callback ? 'Request a callback from Golden Tender about finding and managing tenders.' : 'Contact Golden Tender about tender listings, accounts or support.',
      showCompanyContact: true, action: `/${kind}`, submit: 'Send request', fields: [
      { name: 'name', label: 'Name', max: 100, autocomplete: 'name' },
      { name: 'email', label: 'Email address', type: 'email', max: 254, autocomplete: 'email' },
      ...(callback ? [{ name: 'phone', label: 'Phone number', type: 'tel', max: 25, autocomplete: 'tel' }] : []),
      { name: 'message', label: callback ? 'What would you like to discuss?' : 'Message', type: 'textarea', max: 2000 },
    ] });
    router.get(`/${kind}`, (_req, res) => res.page('form', form(res)));
    router.post(`/${kind}`, guard('CONTACT'), async (req, res) => {
      const result = z.object({ name: nameField, email: emailField,
        message: z.string().trim().min(5).max(2000),
        ...(callback ? { phone: z.string().trim().regex(/^\+?[\d ()-]{7,24}$/).refine((value) => value.replace(/\D/g, '').length >= 7) } : {}),
      }).safeParse(req.body);
      if (!result.success) return res.status(422).page('form', { ...form(res), error: 'Check the fields and enter a message of 5 to 2,000 characters.', values: req.body });
      await Enquiry.create({ ...result.data, kind });
      res.redirect(303, '/contact/received');
    });
  }
  router.get('/contact/received', (_req, res) => res.page('message', { title: 'Request received', message: `Your enquiry has been sent to ${res.locals.site.siteName} support.` }));

  router.use(seo.router);
  return router;
}
