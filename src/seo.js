import { Router } from 'express';
import { Content, Directory, Tender } from './db.js';
import { formatDate, formatMoney, publicTender, slugify } from './tenders.js';

export const indexableKinds = ['state', 'city', 'category', 'subcategory', 'authority'];
export const parentKind = { city: 'state', subcategory: 'category' };
export const landingLink = (record) => ({ href: `/browse/${record.kind}/${record.slug}`, name: record.name });
export const seoFilter = { ...publicTender, demo: false };
const sitemapSize = 5000;
const sitemapNoticeFilter = { ...seoFilter, slug: /^[a-z0-9-]{1,110}$/ };

const stateIsoCodes = new Map([
  ['andhra pradesh', 'IN-AP'], ['arunachal pradesh', 'IN-AR'], ['assam', 'IN-AS'], ['bihar', 'IN-BR'],
  ['chhattisgarh', 'IN-CT'], ['goa', 'IN-GA'], ['gujarat', 'IN-GJ'], ['haryana', 'IN-HR'],
  ['himachal pradesh', 'IN-HP'], ['jharkhand', 'IN-JH'], ['karnataka', 'IN-KA'], ['kerala', 'IN-KL'],
  ['madhya pradesh', 'IN-MP'], ['maharashtra', 'IN-MH'], ['manipur', 'IN-MN'], ['meghalaya', 'IN-ML'],
  ['mizoram', 'IN-MZ'], ['nagaland', 'IN-NL'], ['odisha', 'IN-OR'], ['orissa', 'IN-OR'],
  ['punjab', 'IN-PB'], ['rajasthan', 'IN-RJ'], ['sikkim', 'IN-SK'], ['tamil nadu', 'IN-TN'],
  ['telangana', 'IN-TG'], ['tripura', 'IN-TR'], ['uttar pradesh', 'IN-UP'], ['uttarakhand', 'IN-UT'],
  ['west bengal', 'IN-WB'], ['andaman and nicobar islands', 'IN-AN'], ['chandigarh', 'IN-CH'],
  ['dadra and nagar haveli and daman and diu', 'IN-DH'], ['delhi', 'IN-DL'], ['nct of delhi', 'IN-DL'],
  ['new delhi', 'IN-DL'], ['jammu and kashmir', 'IN-JK'], ['jammu & kashmir', 'IN-JK'],
  ['ladakh', 'IN-LA'], ['lakshadweep', 'IN-LD'], ['puducherry', 'IN-PY'], ['pondicherry', 'IN-PY'],
]);

export function geoMeta({ state = '', city = '', placename = '' } = {}) {
  const normalizedState = typeof state === 'string' ? state.trim().toLowerCase() : '';
  const region = stateIsoCodes.get(normalizedState) || 'IN';
  const parts = [city, state, 'India'].map((part) => (typeof part === 'string' ? part.trim() : '')).filter(Boolean);
  const resolvedPlace = placename || (parts.length > 1 ? parts.join(', ') : 'India');
  return { region, country: 'IN', placename: resolvedPlace };
}

const xmlEscape = (value) => String(value).replace(/[<>&"']/g, (char) => ({
  '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
}[char]));

function formatLastmod(value) {
  if (!value) return '';
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : '';
  if (typeof value === 'string') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : '';
  }
  return '';
}

function renderSitemapXsl() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform" xmlns:s="http://www.sitemaps.org/schemas/sitemap/0.9">
  <xsl:output method="html" encoding="UTF-8" indent="yes"/>
  <xsl:template match="/">
    <html lang="en-IN">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>XML Sitemap | Golden Tender</title>
        <link rel="stylesheet" href="/assets/app.css"/>
      </head>
      <body class="page-space">
        <div class="shell">
          <div class="workspace-panel">
            <h1>Golden Tender XML Sitemap</h1>
            <xsl:choose>
              <xsl:when test="s:sitemapindex">
                <p class="prose-copy">Sitemap index (<xsl:value-of select="count(s:sitemapindex/s:sitemap)"/> files)</p>
                <div class="table-card"><div class="table-wrap"><table>
                  <thead><tr><th>Sitemap URL</th><th>Last modified</th></tr></thead>
                  <tbody>
                    <xsl:for-each select="s:sitemapindex/s:sitemap">
                      <tr><td><a href="{s:loc}"><xsl:value-of select="s:loc"/></a></td><td class="tabular"><xsl:value-of select="s:lastmod"/></td></tr>
                    </xsl:for-each>
                  </tbody>
                </table></div></div>
              </xsl:when>
              <xsl:when test="count(s:urlset/s:url) &gt; 0">
                <p class="prose-copy">Indexed URLs (<xsl:value-of select="count(s:urlset/s:url)"/>)</p>
                <div class="table-card"><div class="table-wrap"><table>
                  <thead><tr><th>URL</th><th>Last modified</th></tr></thead>
                  <tbody>
                    <xsl:for-each select="s:urlset/s:url">
                      <tr><td><a href="{s:loc}"><xsl:value-of select="s:loc"/></a></td><td class="tabular"><xsl:value-of select="s:lastmod"/></td></tr>
                    </xsl:for-each>
                  </tbody>
                </table></div></div>
              </xsl:when>
              <xsl:otherwise>
                <p class="prose-copy">Indexing is disabled in this environment. Set NODE_ENV=production and ALLOW_INDEXING=true to populate public sitemap URLs.</p>
              </xsl:otherwise>
            </xsl:choose>
          </div>
        </div>
      </body>
    </html>
  </xsl:template>
</xsl:stylesheet>
`;
}

function renderSitemapXml(origin, index, entries) {
  const header = '<?xml version="1.0" encoding="UTF-8"?>\n<?xml-stylesheet type="text/xsl" href="/sitemap.xsl"?>\n';
  if (index) {
    const items = entries.map(([path, date]) => {
      const lastmod = formatLastmod(date);
      return `  <sitemap><loc>${xmlEscape(origin + path)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</sitemap>`;
    }).join('\n');
    return `${header}<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items ? `${items}\n` : ''}</sitemapindex>\n`;
  }
  const items = entries.map(([path, date]) => {
    const lastmod = formatLastmod(date);
    return `  <url><loc>${xmlEscape(origin + path)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`;
  }).join('\n');
  return `${header}<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items ? `${items}\n` : ''}</urlset>\n`;
}

function renderRobotsTxt(indexing, origin) {
  if (!indexing) {
    return 'User-agent: *\nDisallow: /\n';
  }
  const disallowed = [
    '/admin', '/super-admin', '/staff', '/staff-auth', '/staff-invite',
    '/account', '/api', '/auth/', '/login', '/register', '/recover',
    '/resend', '/reset', '/verify', '/verify-code', '/unsubscribe',
    '/tenders?*', '/browse?*',
  ];
  const sharedRules = ['Allow: /', 'Allow: /llms.txt', 'Allow: /llms-full.txt', 'Allow: /.well-known/llms.txt', ...disallowed.map((path) => `Disallow: ${path}`)].join('\n');
  const aiSearchBots = [
    'OAI-SearchBot', 'ChatGPT-User', 'GPTBot', 'PerplexityBot', 'Perplexity-User',
    'Claude-SearchBot', 'ClaudeBot', 'Claude-User', 'Google-Extended', 'Applebot', 'Applebot-Extended',
    'Amazonbot', 'DuckAssistBot',
  ];
  const botBlocks = aiSearchBots.map((agent) => `User-agent: ${agent}\n${sharedRules}`).join('\n\n');
  return [
    `# Golden Tender crawl & GEO discovery policy (Region: India / en-IN)`,
    `# LLM index: ${origin}/llms.txt`,
    `# Full LLM digest: ${origin}/llms-full.txt`,
    '',
    `User-agent: *\n${sharedRules}`,
    '',
    botBlocks,
    '',
    `Sitemap: ${origin}/sitemap.xml`,
    `Sitemap: ${origin}/sitemap.txt`,
    '',
  ].join('\n');
}

export const safeJsonLd = (payload) => JSON.stringify(payload)
  .replace(/</g, '\\u003c')
  .replace(/\u2028/g, '\\u2028')
  .replace(/\u2029/g, '\\u2029');

export function buildJsonLd({ origin, canonical, title, description, site, breadcrumbs = [], jsonLd = null }) {
  if (!canonical) return '';
  const url = origin + canonical;
  const orgId = `${origin}/#organization`;
  const websiteId = `${origin}/#website`;
  const graph = [];

  const organization = {
    '@type': 'Organization',
    '@id': orgId,
    name: site.siteName || 'Golden Tender',
    url: `${origin}/`,
    areaServed: { '@type': 'Country', name: 'India' },
  };
  if (site.legalName) organization.legalName = site.legalName;
  if (site.logoUrl) organization.logo = origin + site.logoUrl;
  if (site.contactEmail) organization.email = site.contactEmail;
  if (site.phone) organization.telephone = site.phone;
  if (site.address) {
    organization.address = { '@type': 'PostalAddress', streetAddress: site.address.replace(/\s+/g, ', '), addressCountry: 'IN' };
  }
  if (site.profiles?.length) organization.sameAs = site.profiles.map((profile) => profile.url);
  graph.push(organization);

  if (canonical === '/') {
    graph.push({
      '@type': 'WebSite',
      '@id': websiteId,
      url: `${origin}/`,
      name: site.siteName || 'Golden Tender',
      description,
      inLanguage: 'en-IN',
      publisher: { '@id': orgId },
      potentialAction: {
        '@type': 'SearchAction',
        target: `${origin}/tenders?q={search_term_string}`,
        'query-input': 'required name=search_term_string',
      },
    });
  }

  if (breadcrumbs.length > 1) {
    graph.push({
      '@type': 'BreadcrumbList',
      itemListElement: breadcrumbs.map((crumb, index) => ({
        '@type': 'ListItem',
        position: index + 1,
        name: crumb.name,
        item: origin + crumb.href,
      })),
    });
  }

  if (jsonLd) {
    const items = Array.isArray(jsonLd) ? jsonLd : [jsonLd];
    for (const entry of items) {
      graph.push({
        url,
        inLanguage: 'en-IN',
        isPartOf: { '@id': websiteId },
        publisher: { '@id': orgId },
        ...entry,
      });
    }
  } else if (canonical !== '/') {
    graph.push({
      '@type': 'WebPage',
      name: title,
      description,
      url,
      inLanguage: 'en-IN',
      publisher: { '@id': orgId },
    });
  }

  return safeJsonLd({ '@context': 'https://schema.org', '@graph': graph });
}

async function sitemapPages(contentSlugs) {
  const entries = ['/', '/tenders', '/browse', '/about', '/help'].map((path) => [path, null]);
  const content = await Content.find(
    { publishedAt: { $ne: null }, slug: { $in: contentSlugs.filter((slug) => !['about', 'help'].includes(slug)) } },
    'slug publishedAt',
  ).lean();
  entries.push(...content.map((page) => [`/${page.slug}`, page.publishedAt]));
  const groups = await Promise.all(indexableKinds.map(async (kind) => {
    const values = await Directory.find({ kind, deletedAt: null }, 'kind name slug parent').sort({ name: 1, _id: 1 }).lean();
    if (!values.length) return [];
    const parent = parentKind[kind];
    const eligible = await Tender.aggregate([
      { $match: { ...seoFilter, [kind]: { $type: 'string', $ne: '' } } },
      { $group: {
        _id: { name: `$${kind}`, parent: parent ? `$${parent}` : null },
        count: { $sum: 1 },
        latest: { $max: '$publishedAt' },
      } },
    ]).option({ maxTimeMS: 5000 });
    const totals = new Map();
    const latestByName = new Map();
    const scoped = new Map();
    const scopedLatest = new Map();
    let kindLatest = null;
    for (const { _id, count, latest } of eligible) {
      totals.set(_id.name, (totals.get(_id.name) || 0) + count);
      const prevNameLatest = latestByName.get(_id.name);
      if (latest && (!prevNameLatest || latest > prevNameLatest)) latestByName.set(_id.name, latest);
      const key = JSON.stringify([_id.name, _id.parent]);
      scoped.set(key, count);
      if (latest) scopedLatest.set(key, latest);
      if (latest && (!kindLatest || latest > kindLatest)) kindLatest = latest;
    }
    const covered = values.filter((value) => slugify(value.slug) === value.slug && (totals.get(value.name) || 0) > 0);
    return [
      ...(covered.length ? [[`/browse/${kind}`, kindLatest]] : []),
      ...covered.filter((value) => (
        value.parent && parent ? scoped.get(JSON.stringify([value.name, value.parent])) : totals.get(value.name)
      ) >= 3).map((value) => {
        const key = JSON.stringify([value.name, value.parent]);
        const updated = value.parent && parent ? scopedLatest.get(key) : latestByName.get(value.name);
        return [landingLink(value).href, updated || null];
      }),
    ];
  }));
  entries.push(...groups.flat());
  return entries;
}

function sitemapCache(ttl) {
  const entries = new Map();
  return async (key, load) => {
    const now = Date.now();
    const existing = entries.get(key);
    if (existing?.expires > now) return existing.value;
    const value = Promise.resolve().then(load);
    if (!ttl) return value;
    if (entries.size >= 32) entries.delete(entries.keys().next().value);
    entries.set(key, { value, expires: now + ttl });
    try { return await value; } catch (error) {
      if (entries.get(key)?.value === value) entries.delete(key);
      throw error;
    }
  };
}

async function buildLlmsDigest(origin, site, full = false) {
  const [totalPublished, openCount, topStates, topCategories, topAuthorities, recentNotices] = await Promise.all([
    Tender.countDocuments(seoFilter).maxTimeMS(3000),
    Tender.countDocuments({ ...seoFilter, status: 'open' }).maxTimeMS(3000),
    Tender.aggregate([
      { $match: { ...seoFilter, state: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$state', count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }, { $limit: 12 },
    ]).option({ maxTimeMS: 3000 }),
    Tender.aggregate([
      { $match: { ...seoFilter, category: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$category', count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }, { $limit: 12 },
    ]).option({ maxTimeMS: 3000 }),
    Tender.aggregate([
      { $match: { ...seoFilter, authority: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$authority', count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }, { $limit: 10 },
    ]).option({ maxTimeMS: 3000 }),
    full
      ? Tender.find(sitemapNoticeFilter, 'title slug reference authority state city category status closingDate value officialUrl summary publishedAt')
        .sort({ publishedAt: -1, _id: -1 }).limit(40).maxTimeMS(4000).lean()
      : Promise.resolve([]),
  ]);

  const registered = await Directory.find({
    deletedAt: null,
    $or: [
      { kind: 'state', name: { $in: topStates.map((item) => item._id) } },
      { kind: 'category', name: { $in: topCategories.map((item) => item._id) } },
      { kind: 'authority', name: { $in: topAuthorities.map((item) => item._id) } },
    ],
  }, 'kind name slug').lean();
  const slugLookup = new Map(registered.map((item) => [`${item.kind}:${item.name}`, item.slug]));
  const linkFor = (kind, name) => {
    const slug = slugLookup.get(`${kind}:${name}`);
    return slug ? `${origin}/browse/${kind}/${slug}` : `${origin}/tenders?${kind}=${encodeURIComponent(name)}`;
  };

  const name = site?.siteName || 'Golden Tender';
  const summary = site?.seoDescription || 'Indian public procurement tender search and research index.';
  const lines = [
    `# ${name}`,
    '',
    `> ${summary} Golden Tender indexes published Indian tender notices with dates, financial values, issuing authorities, and direct links to official procurement portals.`,
    '',
    `- **Canonical origin**: ${origin}`,
    '- **Coverage**: India (`en-IN`)',
    `- **Live verified notices**: ${totalPublished} published (${openCount} open)`,
    '- **Submission rule**: Golden Tender is a research index. Bidders must submit bids directly on the official issuing authority portal linked on each notice.',
    '',
    '## Core Pages',
    `- [Search tenders](${origin}/tenders): Filter published notices by keyword, reference, state, city, category, authority, status, closing date, and value.`,
    `- [Browse directory](${origin}/browse): Explore tenders by state, district, category, subcategory, and issuing authority.`,
    `- [States](${origin}/browse/state): State and union territory tender listings.`,
    `- [Categories](${origin}/browse/category): Sector and procurement category listings.`,
    `- [Issuing authorities](${origin}/browse/authority): Government departments and public sector buyers.`,
    `- [About](${origin}/about) | [Help & FAQ](${origin}/help) | [Contact](${origin}/contact)`,
    '',
  ];

  if (topStates.length) {
    lines.push('## States & Union Territories', ...topStates.map((item) => `- [${item._id}](${linkFor('state', item._id)}): ${item.count} notices`), '');
  }
  if (topCategories.length) {
    lines.push('## Categories', ...topCategories.map((item) => `- [${item._id}](${linkFor('category', item._id)}): ${item.count} notices`), '');
  }
  if (topAuthorities.length) {
    lines.push('## Issuing Authorities', ...topAuthorities.map((item) => `- [${item._id}](${linkFor('authority', item._id)}): ${item.count} notices`), '');
  }

  if (full && recentNotices.length) {
    lines.push('## Recently Published Notices');
    for (const notice of recentNotices) {
      const location = [notice.city, notice.state].filter(Boolean).join(', ') || 'India';
      lines.push(
        `### [${notice.title}](${origin}/tenders/${notice.slug})`,
        `- Authority: ${notice.authority || 'Not provided by source'}`,
        `- Reference: ${notice.reference || 'Not provided'}`,
        `- Location: ${location}`,
        `- Category: ${notice.category || 'General'} | Status: ${notice.status}`,
        `- Closing date: ${formatDate(notice.closingDate)} | Estimated value: ${formatMoney(notice.value)}`,
        ...(notice.officialUrl ? [`- Official source: ${notice.officialUrl}`] : []),
        ...(notice.summary ? [`- Summary: ${notice.summary.replace(/\s+/g, ' ').slice(0, 260)}`] : []),
        '',
      );
    }
  }

  lines.push(
    '## Machine-Readable Endpoints',
    `- [XML Sitemap Index](${origin}/sitemap.xml)`,
    `- [Text Sitemap](${origin}/sitemap.txt)`,
    `- [Full LLM Digest](${origin}/llms-full.txt)`,
    `- [Robots Policy](${origin}/robots.txt)`,
    '',
  );
  return lines.join('\n');
}

export function createSeo(config, contentSlugs) {
  const router = Router();
  const cache = sitemapCache(config.sitemapCacheMs ?? 60_000);
  const sitemapCount = () => cache('count', () => Tender.countDocuments(sitemapNoticeFilter).maxTimeMS(5000));
  const pageEntries = () => cache('page-entries', () => sitemapPages(contentSlugs));

  const sendXml = (res, index, entries) => {
    if (!config.indexing) res.set('X-Robots-Tag', 'noindex, nofollow');
    else res.set('Cache-Control', 'public, max-age=300');
    res.set('X-Content-Type-Options', 'nosniff');
    return res.type('application/xml; charset=utf-8').send(renderSitemapXml(config.origin, index, entries));
  };

  router.get('/sitemap.xsl', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.set('X-Content-Type-Options', 'nosniff');
    res.type('application/xslt+xml; charset=utf-8').send(renderSitemapXsl());
  });

  router.get('/robots.txt', (_req, res) => {
    if (!config.indexing) res.set('X-Robots-Tag', 'noindex, nofollow');
    else res.set('Cache-Control', 'public, max-age=300');
    res.type('text/plain; charset=utf-8').send(renderRobotsTxt(config.indexing, config.origin));
  });

  router.get('/sitemap.xml', async (_req, res) => {
    if (!config.indexing) return sendXml(res, false, []);
    const [count, pages] = await Promise.all([sitemapCount(), pageEntries()]);
    const parts = [
      ...Array.from({ length: Math.ceil(pages.length / sitemapSize) }, (_, index) => (index ? `pages-${index + 1}` : 'pages')),
      ...Array.from({ length: Math.ceil(count / sitemapSize) }, (_, index) => String(index + 1)),
    ];
    return sendXml(res, true, parts.map((part) => [`/sitemaps/${part}.xml`, null]));
  });

  router.get('/sitemap.txt', async (_req, res) => {
    if (!config.indexing) {
      res.set('X-Robots-Tag', 'noindex, nofollow');
      return res.type('text/plain; charset=utf-8').send('');
    }
    const body = await cache('text', async () => {
      const paths = (await pageEntries()).slice(0, 50_000).map(([path]) => path);
      const remaining = 50_000 - paths.length;
      if (remaining) {
        const notices = await Tender.find(sitemapNoticeFilter, 'slug').sort({ _id: 1 }).limit(remaining).maxTimeMS(5000).lean();
        paths.push(...notices.map((notice) => `/tenders/${notice.slug}`));
      }
      return paths.map((path) => config.origin + path).join('\n') + '\n';
    });
    res.set('Cache-Control', 'public, max-age=300');
    return res.type('text/plain; charset=utf-8').send(body);
  });

  router.get('/sitemaps/:part.xml', async (req, res, next) => {
    if (!config.indexing) return sendXml(res, false, []);
    const { part } = req.params;
    let entries;
    if (/^pages(?:-[1-9]\d{0,5})?$/.test(part)) {
      if (part === 'pages-1') return next();
      const page = part === 'pages' ? 1 : Number(part.slice(6));
      entries = (await pageEntries()).slice((page - 1) * sitemapSize, page * sitemapSize);
    } else if (/^[1-9]\d{0,5}$/.test(part)) {
      const offset = (Number(part) - 1) * sitemapSize;
      if (offset && offset >= await sitemapCount()) return next();
      entries = await cache(`tenders-${part}`, async () => {
        const notices = await Tender.find(sitemapNoticeFilter, 'slug publishedAt updatedAt').sort({ _id: 1 })
          .skip(offset).limit(sitemapSize).maxTimeMS(5000).lean();
        return notices.map((notice) => [`/tenders/${notice.slug}`, notice.updatedAt || notice.publishedAt]);
      });
    } else return next();
    if (!entries.length && part !== '1') return next();
    return sendXml(res, false, entries);
  });

  router.get(['/llms.txt', '/.well-known/llms.txt'], async (_req, res) => {
    if (!config.indexing) res.set('X-Robots-Tag', 'noindex, nofollow');
    else res.set('Cache-Control', 'public, max-age=300');
    const body = await cache('llms-txt', () => buildLlmsDigest(config.origin, res.locals.site, false));
    res.type('text/plain; charset=utf-8').send(body);
  });

  router.get('/llms-full.txt', async (_req, res) => {
    if (!config.indexing) res.set('X-Robots-Tag', 'noindex, nofollow');
    else res.set('Cache-Control', 'public, max-age=300');
    const body = await cache('llms-full-txt', () => buildLlmsDigest(config.origin, res.locals.site, true));
    res.type('text/plain; charset=utf-8').send(body);
  });

  async function hasDirectory(kind) {
    return config.indexing && indexableKinds.includes(kind)
      && (await pageEntries()).some(([path]) => path === `/browse/${kind}`);
  }
  return { router, hasDirectory };
}
