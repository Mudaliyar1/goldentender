const localHost = hostname => {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1'
    || host === '0.0.0.0' || /^127\./.test(host);
};

// Prefer the deployment's canonical origin for every public URL. When
// developing with a local origin, use the incoming public host if available.
export function publicOrigin(req, fallback) {
  try {
    const configured = new URL(fallback);
    if (!localHost(configured.hostname)) return configured.origin;
    const protocol = req.protocol;
    const host = req.host;
    if (!['http', 'https'].includes(protocol) || !host) return configured.origin;
    const url = new URL(protocol + '://' + host);
    if (url.href !== url.origin + '/') return configured.origin;
    if (localHost(url.hostname)) return configured.origin;
    return url.origin;
  } catch {
    return fallback;
  }
}
