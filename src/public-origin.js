// Public URLs follow the domain used to serve the website.
export function publicOrigin(req, fallback) {
  const protocol = req.protocol;
  const host = req.host;
  if (!['http', 'https'].includes(protocol) || !host) return fallback;
  try {
    const url = new URL(protocol + '://' + host);
    return url.href === url.origin + '/' ? url.origin : fallback;
  } catch {
    return fallback;
  }
}
