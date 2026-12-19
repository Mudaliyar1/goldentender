import { Router } from 'express';
import { z } from 'zod';
import { Attachment, Content, Directory, Enquiry, Tender } from './db.js';
import { contentTitles, parseTestimonials } from './admin.js';
import { emailField, nameField } from './auth.js';
import { objectId } from './security.js';
import { guard } from './traffic.js';
import { clean, directoryKinds, escapePattern, findTenders, listFields, publicFields, publicNotice, publicScope, redactReference, searchUrl, slugify, statuses, tenderQuery, textFilters, urlSafe } from './tenders.js';
import { attachmentFields, sendAttachment } from './attachments.js';
import { createSeo, geoMeta, indexableKinds, landingLink, parentKind, seoScope } from './seo.js';

const browseLabels = { state: 'States', city: 'Cities and districts', dept: 'Departments', category: 'Categories',
  subcategory: 'Subcategories', authority: 'Issuing authorities', source: 'Sources' };
const homeDirectory = ['category'];
const childKind = { state: 'city', category: 'subcategory' };
const homeCrumb = { href: '/', name: 'Home' };
const browseCrumb = { href: '/browse', name: 'Browse tenders' };
const tenderCrumb = { href: '/tenders', name: 'Tenders' };
const kindCrumb = (kind) => ({ href: `/browse/${kind}`, name: browseLabels[kind] });
const todayInIndia = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Kolkata' });
const missing = (res) => res.status(404).page('message', { title: 'Page not found', message: 'This page may have moved or the address may be incorrect.',
  link: { href: '/tenders', text: 'Find tenders' } });
const contentDefaults = {
  about: 'Golden Tender is an Indian public procurement notice index designed for contractors, MSMEs, infrastructure vendors, consultants, and bidding teams. Every published tender organizes the key reference number, issuing authority, procurement portal or department, category, IST closing timeline, estimated value, earnest money deposit, and downloadable tender files in one place.',
  help: 'Learn how to find a tender, read its notice and check the official submission details.',
  'dpdp-policy': 'This Digital Personal Data Protection (DPDP) Act Policy explains how Golden Tender collects, uses, stores, protects, and deletes personal data in compliance with India’s Digital Personal Data Protection Act, 2023 and applicable rules.',
};
const guides = [
  { title: 'Find a tender', text: 'Use the keyword search for a notice title or reference number. Browse by state or category, then narrow the results with the available filters.', href: '/tenders', link: 'Search published tenders' },
  { title: 'Read the notice fields', text: 'Use the public reference to find a notice on Golden Tender. Open the official source for the authority’s submission instructions. Estimated value, earnest money deposit and document fees are shown separately when provided.' },
  { title: 'Check amendments and deadlines', text: 'Always verify the official notice on the issuing authority portal for corrigenda, amendments, revised closing deadlines and submission instructions before bidding. Dates include time and IST time zone when supplied by the source.', href: 'https://eprocure.gov.in/cppp/', link: 'Central Public Procurement Portal' },
  { title: 'Save a search', text: 'Sign in to save a set of filters. Enable email alerts in your account to receive matching published notices.', href: '/login', link: 'Sign in to save searches' },
];
const contentSections = {
  about: [
    {
      title: 'Structured Indian tender discovery',
      text: 'Search active and upcoming notices across Indian states, districts, procurement departments (such as GeM or PWD), categories, subcategories, and issuing authorities. Filters work together cleanly so teams can shortlist relevant opportunities without wading through cluttered portals.',
      href: '/tenders',
      link: 'Browse published tenders',
    },
    {
      title: 'Clear financial and deadline summaries',
      text: 'Each notice highlights estimated contract value, earnest money deposit (EMD), document fees, publication timestamp, and exact closing date and time in IST. Attached tender PDFs and supporting schedules can be inspected directly from the notice page.',
      href: '/browse',
      link: 'Explore the directory',
    },
    {
      title: 'Saved tender watchlists and alert filters',
      text: 'Registered bidders can bookmark active notices, store custom search criteria, and manage optional daily email alerts from their account dashboard. Expired notices are automatically retired from public listings once their closing deadline passes.',
      href: '/login',
      link: 'Sign in to your account',
    },
    {
      title: 'Editorial independence and compliance',
      text: 'Golden Tender operates as an independent procurement research directory and does not host live bid submissions or act as an issuing authority. Always confirm final corrigenda and submission rules with the issuing authority, and review our DPDP Act policy for how we safeguard account data.',
      href: '/dpdp-policy',
      link: 'Read our DPDP Act policy',
    },
  ],
  help: guides,
  'dpdp-policy': [
    {
      title: '1. Data Fiduciary and applicability',
      text: 'Golden Tender acts as a Data Fiduciary for personal data collected digitally on this platform, including user registration, saved tender watchlists, email alert subscriptions, contact enquiries, and callback requests, in alignment with the Digital Personal Data Protection Act, 2023 (DPDP Act).',
    },
    {
      title: '2. Personal data collected and lawful purpose',
      text: 'We collect only minimal personal data required to deliver requested services: your name, email address, phone number (when requesting a callback), securely hashed account credentials, saved search preferences, and message content submitted through contact forms. We do not sell personal data or collect unnecessary sensitive data.',
    },
    {
      title: '3. Notice, explicit consent and withdrawal',
      text: 'Before enabling email tender alerts or processing enquiry details, we state the purpose clearly. Consent for optional email alerts may be withdrawn at any time from your Account settings or via the one-click unsubscribe link included in alert emails, without restricting public tender browsing.',
      href: '/account',
      link: 'Manage account preferences',
    },
    {
      title: '4. Rights of Data Principals',
      text: 'Under the DPDP Act, you have the right to request a summary of personal data being processed, ask for correction or updating of inaccurate details, request erasure of account data when no longer required for the specified purpose or under statutory retention rules, nominate an authorised individual in accordance with the Act, and raise a grievance.',
    },
    {
      title: '5. Security safeguards, retention and breach notification',
      text: 'Accounts are protected using salted cryptographic password hashes, HttpOnly session cookies, strict Content Security Policy headers, and role-based access controls for staff records. Inactive or erased records are permanently removed, and any personal data breach reportable under the DPDP Act will be notified to affected Data Principals and the Data Protection Board of India as prescribed.',
    },
    {
      title: '6. Grievance redressal and contact',
      text: 'To exercise your rights of access, correction, erasure, consent withdrawal, or to submit a privacy grievance under the DPDP Act, please contact our Grievance Officer using our online contact form.',
      href: '/contact',
      link: 'Contact Grievance Officer',
    },
  ],
};

const homePageSize = 3;
const browsePageSize = 24;
const parsePageNumber = (value) => typeof value === 'string' && /^[1-9]\d{0,3}$/.test(value) ? Math.min(200, Number(value)) : 1;

async function browseGroup(kind, limit, visibility, skip = 0) {
  const field = directoryKinds[kind];
  return Tender.aggregate([
    { $match: { ...visibility, [field]: { $type: 'string', $ne: '' } } },
    { $group: { _id: `$${field}`, count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } },
    ...(skip ? [{ $skip: skip }] : []), { $limit: limit },
  ]).option({ maxTimeMS: 3000 });
}
async function directories(kinds, limit, visibility, skip = 0) {
  return Promise.all(kinds.map(async (kind) => {
    const values = await browseGroup(kind, limit, visibility, skip);
    const records = await Directory.find({ kind, name: { $in: values.map((value) => value._id) },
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
    $or: keys.map((kind) => ({ kind, name: tender[directoryKinds[kind] || kind] })),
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
  const visibility = (now = new Date()) => config.production ? seoScope(now) : publicScope(now);
  const seo = createSeo(config, Object.keys(contentTitles));
  const indexed = (req) => !req.query || Object.keys(req.query).length === 0;
  router.get('/', async (req, res) => {
    const scope = visibility();
    const page = parsePageNumber(req.query.page);
    const [notices, groups, totalCount, testimonialContent] = await Promise.all([
      Tender.find(scope, listFields).sort({ publishedAt: -1, _id: -1 }).skip((page - 1) * homePageSize).limit(homePageSize).lean(),
      directories(homeDirectory, 4, scope),
      Tender.countDocuments(scope).maxTimeMS(3000),
      Content.findOne({ slug: 'homepage-testimonials', publishedAt: { $ne: null } }, 'title body').lean(),
    ]);
    const pages = Math.min(200, Math.ceil(totalCount / homePageSize));
    const pager = pages > 1 || page > 1 ? {
      page, pages: Math.max(1, pages), previous: page > 1 ? (page - 1 === 1 ? '/' : `/?page=${page - 1}`) : '',
      next: page < pages ? `/?page=${page + 1}` : '',
    } : null;
    res.page('home', { title: 'Find tenders in India', description: 'Search Indian tender notices by keyword, reference, location or issuing authority.',
      canonical: '/', index: indexed(req), notices: notices.map(publicNotice),
      suggestionPhrases: [...new Set([
        ...(groups[0]?.values || []).map(category => category.name),
        ...notices.map(record => publicNotice(record).title),
      ].filter(Boolean).map(value => value.split(/\s+/).slice(0, 2).join(' ')))], pager, totalCount,
      testimonials: parseTestimonials(testimonialContent?.body) || [], testimonialTitle: testimonialContent?.title || 'Customer testimonials', section: 'home' });
  });
  router.get('/api/tender-suggestions', guard('SEARCH'), async (req, res) => {
    const q = clean(req.query.q, 80);
    res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex');
    if (q.length < 2) return res.json({ suggestions: [] });
    const now = new Date();
    const filter = tenderQuery({ q }, 'regex', now);
    const pattern = new RegExp(escapePattern(q), 'i');
    const rows = await Tender.find({ ...filter, ...visibility(now) }, listFields).sort({ publishedAt: -1, _id: -1 }).limit(12).maxTimeMS(3000).lean();
    const suggestions = [];
    const seen = new Set();
    for (const record of rows) {
      for (const field of ['category', 'department', 'state', 'city']) {
        const value = record[field];
        const key = `${field}:${value}`;
        if (!value || redactReference(value, record) !== value || !pattern.test(value) || seen.has(key) || suggestions.length >= 3) continue;
        seen.add(key);
        suggestions.push({ label: value, meta: textFilters[field], href: searchUrl({ [field]: value }) });
      }
    }
    for (const record of rows.slice(0, 5).map(publicNotice)) {
      if (!record.slug || !record.title) continue;
      suggestions.push({ label: record.title, meta: [record.publicReference, record.authority].filter(Boolean).join(' · '), href: `/tenders/${record.slug}` });
      if (suggestions.length >= 6) break;
    }
    return res.json({ suggestions });
  });
  router.get('/tenders', guard('SEARCH'), async (req, res) => {
    const [results, options] = await Promise.all([
      findTenders(req.query, config.searchMode, {}, !config.production), searchOptions(visibility()),
    ]);
    res.page('search', { title: 'Tender search', description: 'Browse published tender notices and filter by location, authority, category and closing date.',
      canonical: '/tenders', index: indexed(req), section: 'tenders', results, options, heading: 'Find tenders', path: '/tenders', fixed: {},
      breadcrumbs: [homeCrumb, tenderCrumb], browseLinks: ['state', 'city', 'dept', 'category', 'authority'].map(kindCrumb),
      jsonLd: {
        '@type': 'CollectionPage',
        name: 'Indian Tender Search',
        description: 'Search and filter published public procurement notices across India.',
        spatialCoverage: { '@type': 'Country', name: 'India' },
      } });
  });
  router.get('/tenders/:slug', async (req, res) => {
    if (!/^[a-z0-9-]{1,110}$/.test(req.params.slug)) return missing(res);
    const record = await Tender.findOne({ ...visibility(), slug: req.params.slug }, publicFields).lean();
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
    const notice = await Tender.findOne({ ...visibility(), slug: req.params.slug }, '_id reference referenceHistory publicReference').lean();
    if (!notice) return missing(res);
    const document = await Attachment.findOne({ _id: req.params.id, tender: notice._id, scan: 'clean', released: true }).select('+bytes');
    if (!document) return missing(res);
    document.filename = redactReference(document.filename, notice);
    return sendAttachment(res, document);
  });
  router.get('/browse', async (req, res) => res.page('browse', { title: 'Browse tenders', section: 'browse',
    description: 'Find notices by state, city, dept, category or issuing authority.', canonical: '/browse', index: indexed(req),
    breadcrumbs: [homeCrumb, browseCrumb], groups: await directories(Object.keys(directoryKinds), 12, visibility()) }));
  router.get('/browse/:kind', async (req, res) => {
    const { kind } = req.params;
    if (!Object.hasOwn(directoryKinds, kind)) return missing(res);
    const scope = visibility();
    const page = parsePageNumber(req.query.page);
    const skip = (page - 1) * browsePageSize;
    const [primary] = await directories([kind], browsePageSize + 1, scope, skip);
    const hasNext = primary.values.length > browsePageSize && page < 200;
    primary.values = primary.values.slice(0, browsePageSize);
    const groups = [primary];
    if (kind === 'category' && primary.values.length) {
      const [sub] = await directories(['subcategory'], browsePageSize, { ...scope, category: { $in: primary.values.map((item) => item.name) } });
      if (sub.values.length) groups.push(sub);
    }
    const eligible = await seo.hasDirectory(kind);
    const pager = page > 1 || hasNext ? {
      page,
      previous: page > 1 ? (page - 1 === 1 ? `/browse/${kind}` : `/browse/${kind}?page=${page - 1}`) : '',
      next: hasNext ? `/browse/${kind}?page=${page + 1}` : '',
    } : null;
    res.page('browse', { title: `${browseLabels[kind]} with published tenders`, section: 'browse', groups, pager,
      description: `Browse ${browseLabels[kind].toLowerCase()} with published tenders and open a listing to see the available notices.`,
      breadcrumbs: [homeCrumb, browseCrumb, kindCrumb(kind)], index: indexed(req) && eligible, canonical: `/browse/${kind}` });
  });
  router.get('/browse/:kind/:slug', guard('SEARCH'), async (req, res) => {
    const { kind, slug } = req.params;
    if (!Object.hasOwn(directoryKinds, kind) || !slug || slugify(slug) !== slug) return missing(res);
    const record = await Directory.findOne({ kind, slug }, 'kind name slug parent url').lean();
    if (!record) return missing(res);
    const fixed = landingScope(record);
    const parent = parentKind[kind];
    const related = childKind[kind] || (parent && record.parent ? kind : null);
    const relatedScope = childKind[kind] ? fixed : { [parent]: record.parent };
    const scope = visibility();
    const [results, options, parentRecord, groups, confirmedCount] = await Promise.all([
      findTenders(req.query, config.searchMode, fixed, !config.production), searchOptions(scope, fixed),
      parent && record.parent ? Directory.findOne({ kind: parent, name: record.parent }, 'kind name slug').lean() : null,
      related ? directories([related], 12, { ...scope, ...relatedScope }) : [],
      config.indexing && indexed(req) && indexableKinds.includes(kind) ? Tender.countDocuments({ ...seoScope(), ...fixed }).maxTimeMS(3000) : 0,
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
      const sections = contentSections[slug] || [];
      res.page('content', { title: content?.title || title, index: indexed(req) && Boolean(content || contentDefaults[slug]), canonical: `/${slug}`,
        description: body.replace(/\s+/g, ' ').slice(0, 160), breadcrumbs: [homeCrumb, { href: `/${slug}`, name: title }],
        section: slug === 'help' ? 'help' : '', body, guides: sections,
        jsonLd: slug === 'help'
          ? {
            '@type': 'FAQPage',
            name: content?.title || title,
            mainEntity: sections.map((item) => ({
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
