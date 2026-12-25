import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import yauzl from 'yauzl';
import { loadConfig } from '../src/config.js';
import { readImport } from '../src/imports.js';
import { buildTablePdf } from '../src/pdf.js';
import { buildCsv, buildMultiSheetXlsx, buildXlsx } from '../src/workbook.js';
import { geoMeta, safeJsonLd } from '../src/seo.js';
import { markdownToPlainText, renderMarkdown } from '../src/markdown.js';
import { pipeToResponse } from '../src/http-stream.js';

test('media streaming releases sources for disconnected clients and propagates real failures', async () => {
  const closed = new PassThrough();
  closed.destroy();
  const source = Readable.from(['media']);
  await pipeToResponse(source, closed);
  assert.equal(source.destroyed, true);
  const destination = new PassThrough();
  const failure = new Error('Storage failed');
  const broken = new Readable({ read() { this.destroy(failure); } });
  await assert.rejects(pipeToResponse(broken, destination), /Storage failed/);
});

test('policy Markdown exposes safe, unique section links without changing ordinary rendering', () => {
  const headings = [];
  const source = '# **Data** use\n\nText\n\n## Details\n\n# **Data** use';
  const html = renderMarkdown(source, { headings });
  assert.deepEqual(headings, [
    { id: 'policy-section-1', title: 'Data use' },
    { id: 'policy-section-2', title: 'Data use' },
  ]);
  assert.match(html, /<h2 id="policy-section-1"><strong>Data<\/strong> use<\/h2>/);
  assert.doesNotMatch(renderMarkdown(source), /policy-section-/);
});
import { equalText, hashPassword, seal, unseal, verifyPassword } from '../src/security.js';
import { clean, formatDate, formatDateTimeInput, monthCutoff, parseTender, readFilters, searchUrl, tenderQuery } from '../src/tenders.js';

const data = { title: 'Test works', authority: 'Test department' };
test('normalizes money, preserves date-only values and handles IST datetime-local inputs', () => {
  const { data: actual, errors } = parseTender({ ...data, reference: 'AB-के/44', value: '12.05',
    noticeDate: '2026-12-10', closingDate: '2026-12-10T22:30:00Z' });
  assert.deepEqual(errors, {});
  assert.equal(actual.type, null);
  assert.equal(actual.noticeDate, '2026-12-10');
  assert.equal(actual.closingDay, '2026-12-11');
  assert.equal(actual.value.minor, 1205);
  assert.equal(formatDate(actual.noticeDate), '10 Dec 2026');
  assert.match(formatDate(actual.closingDate), /IST$/);
  assert.equal(formatDateTimeInput(actual.closingDate), '2026-12-11T04:00');
  assert.equal(formatDateTimeInput(actual.noticeDate), '2026-12-10T00:00');
  assert.equal(formatDate(null), 'Not provided by source');
  const local = parseTender({ ...data, closingDate: '2026-12-23T11:00' });
  assert.deepEqual(local.errors, {});
  assert.equal(local.data.closingDate, '2026-12-23T05:30:00.000Z');
  assert.equal(local.data.closingDay, '2026-12-23');
  const bad = parseTender({ ...data, closingDate: '2026-02-30T11:00', noticeDate: '2026-02-30', value: '1.004' });
  assert.deepEqual(Object.keys(bad.errors).sort(), ['closingDate', 'noticeDate', 'value']);
  assert.equal(monthCutoff(new Date('2026-12-18T12:00:00Z')).toISOString(), '2026-11-18T12:00:00.000Z');
  assert.equal(monthCutoff(new Date('2026-03-31T12:00:00Z')).toISOString(), '2026-02-28T12:00:00.000Z');
});

test('search accepts bounded fields and quotes literal pattern characters', () => {
  const filters = readFilters({ q: 'C++ (works)', page: 99999, status: { $ne: '' }, emdMin: '0.01', authority: ['test'] });
  assert.deepEqual(filters, { q: 'C++ (works)', emdMin: '0.01' });
  const query = tenderQuery(filters);
  assert.equal(query.publication, 'published');
  assert.equal(query['emd.minor'].$gte, 1);
  assert.ok(query.$or[0].title.test('Repair of C++ (works)'));
  assert.ok(!query.$or[0].title.test('Repair of C works'));
  assert.equal(searchUrl(filters, { page: 2 }), '/tenders?q=C%2B%2B+%28works%29&emdMin=0.01&page=2');
  assert.equal(clean('  test  ', 2), 'te');
});

test('validates bounded import files and provides row errors', async () => {
  const csv = Buffer.from('title,authority,value,closingDate\nRepair,Test works,100.50,2026-12-10\nInvalid,Test works,bad-value,2026-02-30\n');
  const rows = await readImport('test.csv', csv);
  assert.equal(rows[0].data.closingDate, '2026-12-10');
  assert.equal(rows[1].number, 2);
  assert.equal(Object.keys(rows[1].errors).length, 2);
  await assert.rejects(readImport('test.xls', csv), /CSV or XLSX/);
  await assert.rejects(readImport('test.xlsx', csv), /could not be opened/);
  await assert.rejects(readImport('test.csv', Buffer.alloc(2_200_000)), /2 MB/);
  const repeat = await readFile(new URL('./fixtures/correction.csv', import.meta.url));
  assert.equal((await readImport('correction.csv', repeat))[0].data.referenceKey, 'gtimport001');
  const workbook = await readFile(new URL('./fixtures/tenders.xlsx', import.meta.url));
  const [xlsx] = await readImport('tenders.xlsx', workbook);
  assert.equal(xlsx.data.referenceKey, 'xlsx1');
  assert.deepEqual(xlsx.errors, {});
  const bulkRows = [
    ['title', 'authority', 'category', 'closingDate', 'value'],
    ...Array.from({ length: 120 }, (_, idx) => [`Bulk Road Work ${idx + 1}`, 'PWD Bulk', 'Civil Works', '2099-03-01T17:00', '150000']),
  ];
  const parsedBulk = await readImport('bulk.xlsx', buildXlsx(bulkRows));
  assert.equal(parsedBulk.length, 120);
  assert.equal(parsedBulk[0].data.closingDate, '2099-03-01T11:30:00.000Z');
  assert.equal(parsedBulk[119].errors.title, undefined);
  const csvSample = Buffer.from(buildCsv([['title', 'authority'], ['Formula =1+1', 'Auth']]), 'utf8');
  assert.match(csvSample.toString('utf8'), /'=1\+1|Formula =1\+1/);
});

test('stores hashes and authenticates encrypted payloads', async () => {
  const hash = await hashPassword('A correct test passphrase');
  assert.ok(hash.startsWith('argon2id$v1$'));
  assert.equal(await verifyPassword('A correct test passphrase', hash), true);
  assert.equal(await verifyPassword('A different passphrase', hash), false);
  const encrypted = seal('test-token', 'test-secret', 'mail-token');
  assert.equal(unseal(encrypted, 'test-secret', 'mail-token'), 'test-token');
  assert.throws(() => unseal(encrypted, 'test-secret', 'mfa'));
  assert.equal(equalText('abc', 'abc'), true);
  assert.equal(equalText('abc', 'ab'), false);
});

test('configuration requires a shared signing key and explicit live sender', () => {
  const env = { APP_ORIGIN: 'http://localhost:3000', MONGODB_URI: 'mongodb://localhost', MONGODB_DB_NAME: 'test', SESSION_SECRET: 'local-test-secret-must-have-adequate-length' };
  assert.throws(() => loadConfig({ ...env, SESSION_SECRET: '' }), /SESSION_SECRET/);
  assert.equal(loadConfig(env).mailTransport, 'local');
  assert.equal(loadConfig(env).port, undefined);
  assert.equal(loadConfig({ ...env, PORT: '8080' }).port, 8080);
  assert.equal(loadConfig({ ...env, PORT: '8080', APP_ORIGIN: 'http://dev.example.org:8080' }).origin, 'http://dev.example.org:8080');
  assert.throws(() => loadConfig({ ...env, APP_ORIGIN: '' }), /APP_ORIGIN/);
  assert.throws(() => loadConfig({ ...env, MONGODB_DB_NAME: '' }), /MONGODB_DB_NAME/);
  assert.deepEqual(loadConfig({ ...env, MONGODB_DNS_SERVERS: '192.0.2.1, 2001:db8::1' }).mongoDnsServers, ['192.0.2.1', '2001:db8::1']);
  assert.throws(() => loadConfig({ ...env, MONGODB_DNS_SERVERS: 'example.org' }), /MONGODB_DNS_SERVERS/);
  assert.equal(loadConfig({ ...env, GOOGLE_SITE_VERIFICATION_FILE: 'googleexample123.html' }).googleVerificationFile, 'googleexample123.html');
  assert.throws(() => loadConfig({ ...env, GOOGLE_SITE_VERIFICATION_FILE: '../googleexample123.html' }), /GOOGLE_SITE_VERIFICATION_FILE/);
  assert.equal(loadConfig({ ...env, IMPORT_LEASE_SECONDS: '180' }).importLeaseMs, 180_000);
  assert.throws(() => loadConfig({ ...env, IMPORT_LEASE_SECONDS: '5' }), /IMPORT_LEASE_SECONDS/);
  assert.throws(() => loadConfig({ ...env, PORT: '70000' }), /PORT/);
  assert.throws(() => loadConfig({ ...env, MAIL_TRANSPORT: 'brevo' }), /verified sender/);
  assert.throws(() => loadConfig({ ...env, NODE_ENV: 'production' }), /HTTPS/);
});

test('production uses an explicit HTTPS origin and trusts only configured proxy hops', () => {
  const env = {
    NODE_ENV: 'production', APP_ORIGIN: ' https://tenders.example.org/ ',
    PORT: '10000', MONGODB_URI: 'mongodb://localhost', MONGODB_DB_NAME: 'test', SESSION_SECRET: 'local-test-secret-must-have-adequate-length',
    BREVO_API_KEY: 'test-key', BREVO_SENDER_EMAIL: 'sender@example.org',
  };
  const config = loadConfig(env);
  assert.equal(config.origin, 'https://tenders.example.org');
  assert.deepEqual(loadConfig({ ...env, APP_ORIGIN_ALIASES: ' https://www.tenders.example.org/ , https://www.tenders.example.org ' }).originAliases,
    ['https://www.tenders.example.org']);
  assert.throws(() => loadConfig({ ...env, APP_ORIGIN_ALIASES: 'http://www.tenders.example.org' }), /HTTPS APP_ORIGIN_ALIASES/);
  assert.equal(config.trustProxy, 0);
  assert.equal(config.port, 10000);
  assert.equal(config.mailTransport, 'brevo');
  assert.equal(config.indexing, true);
  assert.equal(loadConfig({ ...env, NODE_ENV: 'development', APP_ORIGIN: 'http://localhost:3000' }).indexing, true);
  assert.equal(loadConfig({ ...env, NODE_ENV: 'test', APP_ORIGIN: 'http://localhost:3000' }).indexing, false);
  assert.equal(loadConfig({ ...env, ALLOW_INDEXING: 'false' }).indexing, false);
  assert.equal(loadConfig({ ...env, STAGING_PASSWORD: 'staging-test-long-password' }).indexing, false);
  assert.equal(loadConfig({ ...env, TRUST_PROXY_HOPS: ' 2 ' }).trustProxy, 2);
  assert.throws(() => loadConfig({ ...env, TRUST_PROXY_HOPS: '-1' }), /TRUST_PROXY_HOPS/);
  assert.throws(() => loadConfig({ ...env, APP_ORIGIN: 'http://localhost:3000' }), /HTTPS APP_ORIGIN/);
  assert.throws(() => loadConfig({ ...env, APP_ORIGIN: undefined }), /HTTPS APP_ORIGIN/);
  assert.throws(() => loadConfig({ ...env, APP_ORIGIN: 'https://tenders.example.org/login' }), /APP_ORIGIN must be/);
});

test('resolves Indian ISO 3166-2 geo metadata and escapes JSON-LD safely', () => {
  assert.deepEqual(geoMeta({ state: 'Maharashtra', city: 'Pune' }), { region: 'IN-MH', country: 'IN', placename: 'Pune, Maharashtra, India' });
  assert.deepEqual(geoMeta({ state: 'NCT of Delhi' }), { region: 'IN-DL', country: 'IN', placename: 'NCT of Delhi, India' });
  assert.deepEqual(geoMeta(), { region: 'IN', country: 'IN', placename: 'India' });
  const serialized = safeJsonLd({ title: '</script><script>alert(1)</script>' });
  assert.doesNotMatch(serialized, /<\/script>/);
  assert.match(serialized, /\\u003c\/script>/);
});

test('renders safe Markdown HTML without XSS and extracts plain text', () => {
  const md = [
    '# Guide Heading',
    '',
    'Welcome **MSMEs** with <script>alert(1)</script> and [Search](/tenders).',
    '',
    '- Check **EMD**',
    '- Verify [Portal](javascript:alert(2))',
    '',
    '![Diagram](/page-media/msme-guide/123456789012345678901234)',
  ].join('\n');
  const html = renderMarkdown(md);
  assert.match(html, /<h2>Guide Heading<\/h2>/);
  assert.match(html, /<strong>MSMEs<\/strong>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /javascript:/);
  assert.match(html, /<a href="\/tenders">Search<\/a>/);
  assert.match(html, /<img src="\/page-media\/msme-guide\/123456789012345678901234\?w=640" alt="Diagram" srcset=/);
  const plain = markdownToPlainText(md);
  assert.match(plain, /Guide Heading/);
  assert.doesNotMatch(plain, /\*\*|##/);
});

async function readZipEntries(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      const entries = {};
      zip.on('entry', (entry) => {
        const chunks = [];
        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr) return reject(streamErr);
          stream.on('data', (chunk) => chunks.push(chunk));
          stream.on('end', () => {
            entries[entry.fileName] = Buffer.concat(chunks).toString('utf8');
            zip.readEntry();
          });
        });
      });
      zip.on('end', () => resolve(entries));
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

test('builds multi-sheet XLSX workbooks and paginated A4 table PDFs', async () => {
  const xlsx = buildMultiSheetXlsx([
    { name: 'Summary', rows: [['Metric', 'Count'], ['Employees', '4']] },
    { name: 'Audit & Log / Details', rows: [['User', 'Action'], ['Vijay <Admin>', 'auth.login & export']] },
  ]);
  const entries = await readZipEntries(xlsx);
  assert.ok(entries['xl/worksheets/sheet1.xml']);
  assert.ok(entries['xl/worksheets/sheet2.xml']);
  assert.match(entries['xl/workbook.xml'], /Summary/);
  assert.match(entries['xl/worksheets/sheet1.xml'], /Employees/);
  assert.match(entries['xl/worksheets/sheet2.xml'], /Vijay &lt;Admin&gt;/);

  const manyRows = Array.from({ length: 45 }, (_, idx) => [
    `Row ${idx + 1}`,
    `Long wrapping audit description number ${idx + 1} with Indian Rupees ₹50,000 and — dash`,
    '192.168.1.10',
  ]);
  const pdfBuffer = buildTablePdf({
    title: 'Golden Tender Test PDF Report',
    subtitle: 'Automated unit test output',
    meta: ['Generated: 22 Dec 2026', 'Rows: 45'],
    columns: [
      { label: 'Item', width: 100 },
      { label: 'Description', width: 320 },
      { label: 'IP', width: 120 },
    ],
    rows: manyRows,
    landscape: true,
  });
  const pdfText = pdfBuffer.toString('latin1');
  assert.match(pdfText, /^%PDF-1\.4/);
  assert.match(pdfText, /\/Count 2/);
  assert.match(pdfText, /Golden Tender Test PDF Report/);
  assert.match(pdfText, /Rs\. 50,000/);
  assert.match(pdfText, /%%EOF\s*$/);
});
