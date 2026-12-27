// Shared pure guards rejecting HTML/WAF error pages and non-CSS markup from stylesheet fetches.

const HTML_START_RE = /^<(?:!doctype\s*(?:html\b|>)|html(?:\s|>|\/|$)|head(?:\s|>|\/|$)|body(?:\s|>|\/|$)|script(?:\s|>|\/|$)|meta(?:\s|>|\/|$)|title(?:\s|>|\/|$)|noscript(?:\s|>|\/|$)|style(?:\s|>|\/|$)|iframe(?:\s|>|\/|$)|div(?:\s|>|\/|$)|center(?:\s|>|\/|$))/i;

// Accept CSS, plain text, octet-stream, and SVG/XML (used by external SVG logo/icon probes);
// explicitly reject HTML/XHTML and unrelated MIME types (JS, JSON, images, fonts).
export function isAcceptableCssContentType(contentType) {
  if (!contentType) return true;
  const ct = String(contentType).split(';', 1)[0].trim().toLowerCase();
  if (!ct) return true;
  if (ct.includes('html')) return false;
  return (
    ct === 'text/css' ||
    ct === 'text/plain' ||
    ct === 'application/octet-stream' ||
    ct === 'image/svg+xml' ||
    ct === 'text/xml' ||
    ct === 'application/xml' ||
    ct.includes('css') ||
    ct.includes('svg')
  );
}

// Skip leading UTF-8 BOM, whitespace, HTML comments (<!-- ... -->), and optional XML prologs (<? ... ?>).
function skipLeadingMarkupNoise(text, skipXmlProlog) {
  let i = 0;
  const n = Math.min(text.length, 2048);
  if (text.charCodeAt(0) === 0xFEFF) i = 1;
  while (i < n) {
    while (i < n && text.charCodeAt(i) <= 32) i++;
    if (i >= n) return -1;
    if (text.charCodeAt(i) !== 60) return -1; // not '<'
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end === -1) return -1;
      i = end + 3;
      continue;
    }
    if (skipXmlProlog && text.startsWith('<?', i)) {
      const end = text.indexOf('?>', i + 2);
      if (end === -1) return -1;
      i = end + 2;
      continue;
    }
    return i;
  }
  return -1;
}

// Detect HTML/XHTML/WAF documents (including spaceless `<!doctypehtml>`) while allowing SVG & CSS.
export function isHtmlPayload(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  const idx = skipLeadingMarkupNoise(text, true);
  if (idx === -1) return false;
  return HTML_START_RE.test(text.slice(idx, idx + 32));
}

// Stricter CSS-only guard: valid CSS never starts with `<` (other than `<!--` CDO comments),
// so any leading `<tag`, `<!doctype`, or `<?xml` (HTML, XHTML, SVG, XML error) is non-CSS markup.
export function isNonCssMarkup(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  return skipLeadingMarkupNoise(text, false) !== -1;
}
