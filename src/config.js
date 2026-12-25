import { isIP } from 'node:net';
import { createECDH } from 'node:crypto';
import { trafficSettings } from './traffic.js';

function parseOrigin(value, name, production) {
  const origin = URL.parse(value);
  if (!origin || !['http:', 'https:'].includes(origin.protocol) || origin.href !== origin.origin + '/') {
    throw new Error(`${name} must be an HTTP(S) origin without credentials, a path, query, or fragment.`);
  }
  if (production && origin.protocol !== 'https:') throw new Error(`Production requires an HTTPS ${name}.`);
  return origin;
}

export function requestOrigin(req, config) {
  const incoming = URL.parse(`${req.protocol}://${req.host}`);
  const allowed = [config.origin, ...(config.originAliases || [])];
  return incoming?.href === incoming?.origin + '/' && allowed.includes(incoming.origin) ? incoming.origin : config.origin;
}

export function loadConfig(env = process.env) {
  const pushPublicKey = env.PUSH_VAPID_PUBLIC_KEY?.trim() || '';
  const pushPrivateKey = env.PUSH_VAPID_PRIVATE_KEY?.trim() || '';
  const pushSubject = env.PUSH_VAPID_SUBJECT?.trim() || '';
  if ([pushPublicKey, pushPrivateKey, pushSubject].some(Boolean)) {
    try {
      const ecdh = createECDH('prime256v1');
      if (!/^[A-Za-z0-9_-]{87}$/.test(pushPublicKey) || !/^[A-Za-z0-9_-]{43}$/.test(pushPrivateKey)
        || !/^(?:mailto:[^\s@]+@[^\s@]+\.[^\s@]+|https:\/\/[^\s]+)$/.test(pushSubject)) throw new Error();
      ecdh.setPrivateKey(Buffer.from(pushPrivateKey, 'base64url'));
      if (ecdh.getPublicKey().toString('base64url') !== pushPublicKey) throw new Error();
    } catch { throw new Error('Set matching PUSH_VAPID_PUBLIC_KEY, PUSH_VAPID_PRIVATE_KEY and PUSH_VAPID_SUBJECT values.'); }
  }
  const production = env.NODE_ENV === 'production';
  const configuredOrigin = env.APP_ORIGIN?.trim();
  if (!configuredOrigin) {
    throw new Error(production ? 'Production requires an HTTPS APP_ORIGIN. Set it to the public website origin.'
      : 'Set APP_ORIGIN to the website origin in the environment.');
  }
  const port = env.PORT === undefined ? undefined : Number(env.PORT);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error('Set PORT to a valid port number (1–65535).');
  }
  const origin = parseOrigin(configuredOrigin, 'APP_ORIGIN', production);
  const pushPublicOrigin = env.PUSH_PUBLIC_ORIGIN?.trim()
    ? parseOrigin(env.PUSH_PUBLIC_ORIGIN.trim(), 'PUSH_PUBLIC_ORIGIN', production).origin : origin.origin;
  const originAliases = [...new Set((env.APP_ORIGIN_ALIASES || '').split(',').map(value => value.trim()).filter(Boolean)
    .map(value => parseOrigin(value, 'APP_ORIGIN_ALIASES', production).origin))];
  if (!env.MONGODB_URI) throw new Error('MONGODB_URI is required.');
  const database = env.MONGODB_DB_NAME?.trim();
  if (!database) throw new Error('MONGODB_DB_NAME is required.');
  const mongoDnsServers = (env.MONGODB_DNS_SERVERS || '').split(',').map(value => value.trim()).filter(Boolean);
  if (mongoDnsServers.some(value => !isIP(value))) throw new Error('MONGODB_DNS_SERVERS requires comma-separated IP addresses.');
  let cloudinary = null;
  if (env.CLOUDINARY_URL) {
    const media = URL.parse(env.CLOUDINARY_URL.trim());
    if (!media || media.protocol !== 'cloudinary:' || !media.username || !media.password || !/^[\w-]+$/.test(media.hostname)
      || !['', '/'].includes(media.pathname) || media.port || media.search || media.hash) throw new Error('Set a valid CLOUDINARY_URL.');
    cloudinary = { cloud_name: media.hostname, api_key: decodeURIComponent(media.username), api_secret: decodeURIComponent(media.password), secure: true };
  }
  if ((env.SESSION_SECRET || '').length < 32) throw new Error('Set a shared SESSION_SECRET of at least 32 characters.');
  const mailTransport = env.MAIL_TRANSPORT || (production ? 'brevo' : 'local');
  const senderEmail = env.BREVO_SENDER_EMAIL?.trim() || '';
  const senderName = env.BREVO_SENDER_NAME?.trim() || 'golden tender';
  if (!['brevo', 'local'].includes(mailTransport) || (production && mailTransport !== 'brevo')) {
    throw new Error('Set a supported MAIL_TRANSPORT.');
  }
  if (mailTransport === 'brevo' && (!env.BREVO_API_KEY || !senderEmail)) {
    throw new Error('Brevo requires an API key and verified sender address.');
  }
  if (mailTransport === 'brevo' && !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}$/.test(senderEmail)) {
    throw new Error('BREVO_SENDER_EMAIL must be a valid email address without quotes or trailing characters.');
  }
  const mailWorker = env.MAIL_WORKER || 'inline';
  if (!['inline', 'external'].includes(mailWorker)) throw new Error('Set MAIL_WORKER to inline or external.');
  const proxyHops = Number(env.TRUST_PROXY_HOPS?.trim() || 0);
  const proxyRanges = env.TRUST_PROXY_CIDRS?.split(',').map((value) => value.trim()).filter(Boolean);
  for (const range of proxyRanges || []) {
    const [address, prefix, extra] = range.split('/');
    const version = isIP(address);
    if (!version || extra !== undefined || (prefix !== undefined && (!/^\d{1,3}$/.test(prefix) || Number(prefix) < 1 || Number(prefix) > (version === 4 ? 32 : 128)))) {
      throw new Error('TRUST_PROXY_CIDRS requires comma-separated IP addresses or CIDR ranges.');
    }
  }
  const searchMode = env.SEARCH_MODE || (production ? 'text' : 'regex');
  if (!Number.isInteger(proxyHops) || proxyHops < 0) {
    throw new Error('Check TRUST_PROXY_HOPS.');
  }
  if (!['text', 'regex'].includes(searchMode)) throw new Error('Unknown SEARCH_MODE.');
  if (Boolean(env.GOOGLE_CLIENT_ID) !== Boolean(env.GOOGLE_CLIENT_SECRET)) {
    throw new Error('Google sign-in requires both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.');
  }
  const googleVerificationFile = env.GOOGLE_SITE_VERIFICATION_FILE?.trim() || '';
  if (googleVerificationFile && !/^google[a-z0-9_-]+\.html$/i.test(googleVerificationFile)) {
    throw new Error('GOOGLE_SITE_VERIFICATION_FILE must be the original Google HTML verification filename.');
  }
  const sitemapCacheMs = Number(env.SITEMAP_CACHE_MS ?? 60_000);
  const indexNowKey = env.INDEXNOW_KEY || '';
  if (indexNowKey && !/^[a-zA-Z0-9-]{8,128}$/.test(indexNowKey)) throw new Error('INDEXNOW_KEY must contain 8–128 letters, digits or hyphens.');
  if (!Number.isInteger(sitemapCacheMs) || sitemapCacheMs < 0 || sitemapCacheMs > 600_000) throw new Error('Check SITEMAP_CACHE_MS.');
  const importConcurrency = Number(env.IMPORT_CONCURRENCY ?? 2);
  if (!Number.isInteger(importConcurrency) || importConcurrency < 1 || importConcurrency > 10) throw new Error('Check IMPORT_CONCURRENCY.');
  const importLeaseSeconds = Number(env.IMPORT_LEASE_SECONDS ?? 120);
  if (!Number.isInteger(importLeaseSeconds) || importLeaseSeconds < 60 || importLeaseSeconds > 900) throw new Error('Set IMPORT_LEASE_SECONDS between 60 and 900.');
  const stagingPassword = env.STAGING_PASSWORD || '';
  if (stagingPassword && (stagingPassword.length < 16 || origin.protocol !== 'https:' || env.ALLOW_INDEXING === 'true')) {
    throw new Error('Private staging requires an HTTPS APP_ORIGIN, a STAGING_PASSWORD of at least 16 characters, and indexing disabled.');
  }
  return {
    pushPublicOrigin,
    push: pushPublicKey ? { publicKey: pushPublicKey, privateKey: pushPrivateKey, subject: pushSubject } : null,
    production, origin: origin.origin, originAliases, port, bindHost: env.APP_BIND_HOST?.trim() || undefined,
    trustProxy: proxyRanges?.length ? proxyRanges : proxyHops, searchMode,
    traffic: trafficSettings(env), sitemapCacheMs, indexNowKey, importConcurrency, importLeaseMs: importLeaseSeconds * 1000, stagingPassword,
    mongoUri: env.MONGODB_URI, database, mongoDnsServers,
    sessionSecret: env.SESSION_SECRET,
    indexing: !stagingPassword && env.ALLOW_INDEXING !== 'false' && env.NODE_ENV !== 'test',
    mailTransport, mailWorker, brevoKey: env.BREVO_API_KEY,
    senderEmail, senderName,
    scanner: env.CLAMSCAN_PATH || '', cloudinary, legacyMediaForTests: env.NODE_ENV === 'test',
    googleClientId: env.GOOGLE_CLIENT_ID,
    googleClientSecret: env.GOOGLE_CLIENT_SECRET,
    googleVerificationFile,
  };
}
