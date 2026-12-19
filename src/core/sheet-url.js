// Relative CSS url() resolution and background-image layer extraction for adoptedStyleSheets delta rules.

import { splitTopLevel, splitWhitespaceTopLevel } from './color-parse.js';

export const BG_IMAGE_FN_RE = /(?:url|image-set|image|element|cross-fade|paint|-webkit-canvas|-webkit-image-set|gradient)\(/i;
const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi;

export function resolveCssUrls(val, baseHref) {
  if (!baseHref || !val || (val.indexOf('url(') === -1 && val.indexOf('URL(') === -1)) return val;
  return val.replace(CSS_URL_RE, (full, q1, q2, q3) => {
    const raw = q1 !== undefined ? q1 : q2 !== undefined ? q2 : q3;
    if (!raw) return full;
    const low = raw.trim().toLowerCase();
    if (
      low.startsWith('data:') || low.startsWith('blob:') || low.startsWith('#') ||
      low.startsWith('http://') || low.startsWith('https://') || low.startsWith('//')
    ) return full;
    try {
      const abs = new URL(raw, baseHref).href.replace(/["\\]/g, '\\$&');
      return 'url("' + abs + '")';
    } catch {
      return full;
    }
  });
}

export function extractBgImageValue(prop, val, baseHref) {
  if (!val || val.indexOf('(') === -1 || !BG_IMAGE_FN_RE.test(val)) return '';
  if (prop === 'background-image') return resolveCssUrls(val.trim(), baseHref);
  if (prop !== 'background') return '';
  const layers = splitTopLevel(val.trim(), ',');
  let found = false;
  const imgs = [];
  for (let i = 0; i < layers.length; i++) {
    const toks = splitWhitespaceTopLevel(layers[i].trim());
    let layerImg = 'none';
    for (let j = 0; j < toks.length; j++) {
      if (toks[j].indexOf('(') !== -1 && BG_IMAGE_FN_RE.test(toks[j])) {
        layerImg = toks[j];
        found = true;
        break;
      }
    }
    imgs.push(layerImg);
  }
  return found ? resolveCssUrls(imgs.join(', '), baseHref) : '';
}
