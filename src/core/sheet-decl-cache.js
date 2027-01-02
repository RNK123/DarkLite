// Declaration cache sentinel replay & seen-property tracking extracted from sheet-decl.js.

export function readSeenMask(seen) {
  let m = 0;
  if (seen.bg) m |= 1;
  if (seen.bgImg) m |= 2;
  if (seen.shadow) m |= 4;
  if (seen.border) m |= 8;
  if (seen.textShadow) m |= 16;
  if (seen.fill) m |= 32;
  if (seen.stroke) m |= 64;
  if (seen.bgUrl) m |= 128;
  if (seen.bgImgNone) m |= 256;
  if (seen.borderImg) m |= 512;
  return m;
}

export function applySeenMask(seen, m) {
  if (m & 1) seen.bg = true;
  if (m & 2) seen.bgImg = true;
  if (m & 4) seen.shadow = true;
  if (m & 8) seen.border = true;
  if (m & 16) seen.textShadow = true;
  if (m & 32) seen.fill = true;
  if (m & 64) seen.stroke = true;
  if (m & 128) seen.bgUrl = true;
  if (m & 256) seen.bgImgNone = true;
  if (m & 512) seen.borderImg = true;
  if (seen.bg && seen.bgImg && seen.bgImgNone && seen.shadow && seen.border && seen.borderImg && seen.textShadow && seen.fill && seen.stroke) {
    seen._all = true;
  }
}

export function shouldSuppressReset(prop, lv, seen) {
  if (!seen) return false;
  const isResetKw = lv === 'transparent' || lv === 'none' || lv === 'initial';
  if (prop === 'background-color') return isResetKw && !seen.bg;
  if (prop === 'background') return isResetKw && !seen.bg && !seen.bgImg;
  if (prop === 'background-image') return (lv === 'none' || lv === 'initial') && !seen.bgImg;
  if (prop === 'border-image-source') return (lv === 'none' || lv === 'initial') && !seen.borderImg;
  if (prop === 'box-shadow' || prop === '-webkit-box-shadow') return (lv === 'none' || lv === 'initial') && !seen.shadow;
  if (prop === 'text-shadow') return (lv === 'none' || lv === 'initial') && !seen.textShadow;
  if (prop.startsWith('border') || prop === 'outline' || prop === 'outline-color') {
    return (lv === 'transparent' || lv === 'currentcolor' || lv === 'initial') && !seen.border;
  }
  if (prop === 'fill') return (lv === 'none' || lv === 'initial') && !seen.fill;
  if (prop === 'stroke') return (lv === 'none' || lv === 'initial') && !seen.stroke;
  return false;
}

export function markSeenProp(seen, prop) {
  if (!seen || seen._all) return;
  const c0 = prop.charCodeAt(0);
  if (c0 === 99) return; // 'color' / 'caret-color' / 'column-rule*'
  if (c0 === 98) { // 'b'
    if (prop === 'background-color') seen.bg = true;
    else if (prop === 'background') { seen.bg = true; seen.bgImg = true; }
    else if (prop === 'background-image') seen.bgImg = true;
    else if (prop === 'box-shadow') seen.shadow = true;
    else if (prop === 'border-image-source' || prop === 'border-image') { seen.borderImg = true; seen.border = true; }
    else if (prop.startsWith('border')) seen.border = true;
  } else if (prop === 'text-shadow') seen.textShadow = true;
  else if (prop === '-webkit-box-shadow') seen.shadow = true;
  else if (prop === 'fill') seen.fill = true;
  else if (prop === 'stroke') seen.stroke = true;
  else return;
  if (seen.bg && seen.bgImg && seen.bgImgNone && seen.shadow && seen.border && seen.borderImg && seen.textShadow && seen.fill && seen.stroke) {
    seen._all = true;
  }
}

export function cacheSmall(propMap, val, v) {
  if (propMap && propMap.size < 512) propMap.set(val, v);
}

/**
 * Replay a cached declaration entry (string sentinel `\x01..\x06`, plain string, or var-bearing object).
 */
export function applyDeclCacheHit(hit, prop, important, onVarUse, seen) {
  if (hit === '') return '';
  if (typeof hit === 'string') {
    const hc0 = hit.charCodeAt(0);
    if (hc0 === 1) {
      const lv = hit.slice(1);
      if (shouldSuppressReset(prop, lv, seen)) return '';
      if (seen && (prop === 'background-image' || prop === 'background') && (lv === 'none' || lv === 'initial' || lv === 'transparent')) {
        seen.bgImgNone = true;
      }
      return `${prop}:${lv}${important ? '!important' : ''};`;
    }
    if (hc0 === 5) {
      const imp = important ? '!important' : '';
      let out = '';
      if (!seen || seen.bg) out += `background-color:transparent${imp};`;
      if (!seen || seen.bgImg) { out += `background-image:none${imp};`; if (seen) seen.bgImgNone = true; }
      return out;
    }
    if (hc0 === 6) {
      const imp = important ? '!important' : '';
      const flt = hit.slice(1);
      let out = (!seen || seen.bg) ? `background-color:transparent${imp};` : '';
      if (flt) out += `filter:${flt}${imp};`;
      return out;
    }
    if (hc0 === 2) {
      if (seen && !seen.border) return '';
      return `${hit.slice(1)}${important ? '!important' : ''};`;
    }
    if (hc0 === 3) {
      const hadBgImg = !!(seen && seen.bgImg);
      markSeenProp(seen, 'background-color');
      const v = hit.slice(1), imp = important ? '!important' : '';
      if (hadBgImg) { if (seen) seen.bgImgNone = true; return `background-color:${v}${imp};background-image:none${imp};`; }
      return `background-color:${v}${imp};`;
    }
    if (hc0 === 4) {
      const hadBg = !!(seen && seen.bg);
      markSeenProp(seen, 'background');
      const v = hit.slice(1), imp = important ? '!important' : '';
      return hadBg ? `background-image:${v}${imp};background-color:transparent${imp};` : `background-image:${v}${imp};`;
    }
    markSeenProp(seen, prop);
    return important ? hit.slice(0, -1) + '!important;' : hit;
  }
  if (onVarUse) {
    const uses = hit.u;
    for (let k = 0; k < uses.length; k += 2) onVarUse(uses[k], uses[k + 1]);
  }
  if (hit.bg3 !== undefined) {
    const hadBgImg = !!(seen && seen.bgImg);
    markSeenProp(seen, 'background');
    const imp = important ? '!important' : '';
    if (hadBgImg) { if (seen) seen.bgImgNone = true; return `background-color:${hit.bg3}${imp};background-image:none${imp};`; }
    return `background-color:${hit.bg3}${imp};`;
  }
  if (hit.bg4 !== undefined) {
    const hadBg = !!(seen && seen.bg);
    markSeenProp(seen, 'background');
    const imp = important ? '!important' : '';
    return hadBg ? `background-image:${hit.bg4}${imp};background-color:transparent${imp};` : `background-image:${hit.bg4}${imp};`;
  }
  markSeenProp(seen, prop);
  return important ? hit.i : hit.o;
}
