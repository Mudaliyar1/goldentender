export function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const origin = new URL(env.APP_ORIGIN || 'http://localhost:3000');
  if (!['http:', 'https:'].includes(origin.protocol) || origin.href !== origin.origin + '/') {
    throw new Error('APP_ORIGIN must be an HTTP(S) origin.');
  }
  if (!env.MONGODB_URI) throw new Error('MONGODB_URI is required.');
  if ((env.SESSION_SECRET || '').length < 32) throw new Error('Set a shared SESSION_SECRET of at least 32 characters.');
  if (production && origin.protocol !== 'https:') throw new Error('Production requires HTTPS APP_ORIGIN.');
  const mailTransport = env.MAIL_TRANSPORT || (production ? 'brevo' : 'local');
  if (!['brevo', 'local'].includes(mailTransport) || (production && mailTransport !== 'brevo')) {
    throw new Error('Set a supported MAIL_TRANSPORT.');
  }
  if (mailTransport === 'brevo' && (!env.BREVO_API_KEY || !env.BREVO_SENDER_EMAIL)) {
    throw new Error('Brevo requires an API key and verified sender address.');
  }
  const mailWorker = env.MAIL_WORKER || 'inline';
  if (!['inline', 'external'].includes(mailWorker)) throw new Error('Set MAIL_WORKER to inline or external.');
  const trustProxy = Number(env.TRUST_PROXY_HOPS || 0);
  const port = Number(env.PORT || 3000);
  const searchMode = env.SEARCH_MODE || (production ? 'text' : 'regex');
  if (!Number.isInteger(trustProxy) || trustProxy < 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Check PORT and TRUST_PROXY_HOPS.');
  }
  if (!['text', 'regex'].includes(searchMode)) throw new Error('Unknown SEARCH_MODE.');
  if (Boolean(env.GOOGLE_CLIENT_ID) !== Boolean(env.GOOGLE_CLIENT_SECRET)) {
    throw new Error('Google sign-in requires both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.');
  }
  return {
    production, origin: origin.origin, port, trustProxy, searchMode,
    mongoUri: env.MONGODB_URI, database: env.MONGODB_DB_NAME || 'golden_tender',
    sessionSecret: env.SESSION_SECRET,
    indexing: production && env.ALLOW_INDEXING === 'true',
    mailTransport, mailWorker, brevoKey: env.BREVO_API_KEY,
    senderEmail: env.BREVO_SENDER_EMAIL, senderName: env.BREVO_SENDER_NAME || 'Golden Tender',
    scanner: env.CLAMSCAN_PATH || '',
    googleClientId: env.GOOGLE_CLIENT_ID,
    googleClientSecret: env.GOOGLE_CLIENT_SECRET,
  };
}
