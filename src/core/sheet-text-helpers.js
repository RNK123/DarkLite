// Keyframe emitter, @import resolver, and body seen-mask helper extracted from sheet-text.js.
import { PROP_ROLE } from './constants.js';
import {
  DF_BG, DF_SHADOW, DF_FILL, DF_STROKE, DF_BORDER_SIDE, DF_BORDER_FULL, DF_BORDER_COLOR,
} from './css-text-parser.js';
import { isPrefersDarkMedia, rewriteDeclaration } from './sheet-decl.js';
import { stripPrintFromMedia } from './sheet-decl-helpers.js';

export function computeBodySeenMask(body, dFlags) {
  let m = 0;
  if (dFlags & DF_BG) m |= 1;
  if (dFlags & (DF_BORDER_SIDE | DF_BORDER_FULL | DF_BORDER_COLOR)) m |= 8;
  if (dFlags & DF_SHADOW) m |= 4;
  if (dFlags & DF_FILL) m |= 32;
  if (dFlags & DF_STROKE) m |= 64;
  if (body.indexOf('background') !== -1) {
    if (body.indexOf('background-image:') !== -1 || body.indexOf('background:') !== -1) m |= 2;
    if (body.indexOf('background-image:none') !== -1) m |= 256;
  }
  if (body.indexOf('text-shadow:') !== -1) m |= 16;
  if (body.indexOf('border-image') !== -1) m |= 512;
  if (!(m & 8) && body.indexOf('outline') !== -1) m |= 8;
  return m;
}

export function emitKeyframesList(header, frames, transformer, onVarUse, opts, seen, stats) {
  let anyChanged = false;
  const frameParts = [];
  for (let f = 0; f < frames.length; f++) {
    const fr = frames[f];
    let fBody = '';
    for (let k = 0; k < fr.d.length; k++) {
      const [prop, val, imp] = fr.d[k];
      if (PROP_ROLE.has(prop) || prop === 'text-emphasis') {
        const rew = rewriteDeclaration(prop, val, imp, transformer, onVarUse, opts, 0, seen);
        if (rew) {
          anyChanged = true;
          if (!rew.startsWith(prop + ':')) fBody += `${prop}:${val}${imp ? '!important' : ''};`;
          fBody += rew;
          continue;
        }
      }
      fBody += `${prop}:${val}${imp ? '!important' : ''};`;
    }
    frameParts.push(`${fr.s}{${fBody}}`);
  }
  if (!anyChanged) return '';
  stats.totalRules++;
  stats.rewrittenRules++;
  return `${header}{${frameParts.join('')}}`;
}

export function resolveImportsList(rawImports, baseHref) {
  const crossOriginImports = [];
  for (let i = 0; i < rawImports.length; i++) {
    const imp = rawImports[i];
    let rest = (imp.media || '').trim();
    const wrappers = [];
    let matchedCond = true;
    while (matchedCond && rest) {
      matchedCond = false;
      const lm = rest.match(/^layer(?:\(\s*([^)]*)\s*\))?(?:\s+|$)/i);
      if (lm) {
        const ln = lm[1] ? lm[1].trim() : '';
        wrappers.push(ln ? `@layer ${ln}` : '@layer');
        rest = rest.slice(lm[0].length).trim();
        matchedCond = true;
        continue;
      }
      const sm = rest.match(/^supports\(\s*/i);
      if (sm) {
        const prevLen = rest.length;
        let depth = 1, si = sm[0].length;
        while (si < rest.length && depth > 0) {
          const sc = rest.charCodeAt(si);
          if (sc === 40) depth++;
          else if (sc === 41) depth--;
          si++;
        }
        const sup = rest.slice(sm[0].length, si - 1).trim();
        if (sup) wrappers.push(`@supports (${sup})`);
        rest = rest.slice(si).trim();
        if (rest.length < prevLen) matchedCond = true;
      }
    }
    if (rest) {
      const cleanM = stripPrintFromMedia(rest);
      if (cleanM === null || isPrefersDarkMedia(cleanM)) continue;
      if (cleanM && !/^\s*all\s*$/i.test(cleanM)) wrappers.push(`@media ${cleanM}`);
    }
    let abs = imp.url;
    try { abs = new URL(imp.url, baseHref || undefined).href; } catch {}
    crossOriginImports.push({ url: abs, wrappers });
  }
  return crossOriginImports;
}
