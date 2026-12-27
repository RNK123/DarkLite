// Zero-dependency, provably collision-free JS identifier compactor for DarkLite bundles.
// Uses strict disjoint-alphabet renaming per isolated module scope:
//   - Only renames explicitly declared non-exported local bindings
//   - Never touches property accesses (.x, ?.x), object keys (x:), shorthand properties ({ x }),
//     destructuring keys ({ x } = o), class/object method names, labels, or globals
//   - Replacement names are strictly disjoint from all identifiers present in the module,
//     making scope/shadowing collisions mathematically impossible.

export const JS_KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete',
  'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import',
  'in', 'instanceof', 'let', 'new', 'null', 'return', 'static', 'super', 'switch', 'this', 'throw',
  'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'async', 'of', 'from', 'as',
  'get', 'set', 'target', 'meta', 'arguments', 'eval', 'undefined', 'NaN', 'Infinity',
  // Standard browser / WebExtension / JS globals so a shadowed param never renames a global ref
  'window', 'document', 'self', 'globalThis', 'navigator', 'location', 'history', 'performance',
  'console', 'Math', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Map', 'Set', 'WeakMap',
  'WeakSet', 'WeakRef', 'Promise', 'RegExp', 'Date', 'JSON', 'URL', 'Error', 'TypeError',
  'RangeError', 'Symbol', 'Uint8Array', 'Uint16Array', 'Int32Array', 'Float32Array', 'Float64Array',
  'CSSStyleSheet', 'CSSStyleRule', 'CSSRule', 'MutationObserver', 'IntersectionObserver',
  'ResizeObserver', 'NodeFilter', 'Element', 'HTMLElement', 'SVGElement', 'ShadowRoot',
  'Document', 'Window', 'Node', 'Event', 'CustomEvent', 'Image', 'HTMLImageElement',
  'HTMLStyleElement', 'HTMLLinkElement', 'chrome', 'browser', 'sessionStorage', 'localStorage',
  'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout',
  'setInterval', 'clearInterval', 'queueMicrotask', 'fetch', 'atob', 'btoa', 'decodeURIComponent',
  'encodeURIComponent', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'matchMedia',
  'devicePixelRatio', 'innerWidth', 'innerHeight', 'Text', 'Comment', 'DocumentFragment',
]);

export const REGEX_PREV = new Set([
  '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>', '\n',
]);
export const REGEX_KW = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'else', 'do', 'yield', 'await',
]);

const isIdStart = (cc) =>
  (cc >= 97 && cc <= 122) || (cc >= 65 && cc <= 90) || cc === 95 || cc === 36;
const isIdPart = (cc) =>
  isIdStart(cc) || (cc >= 48 && cc <= 57);

export function tokenize(src) {
  const tokens = [];
  const n = src.length;
  let i = 0;
  let lastKind = 'p';
  let lastTok = ';';

  const prevAllowsRegex = () => {
    if (lastKind === 'id') return REGEX_KW.has(lastTok);
    const ch = lastTok[lastTok.length - 1];
    return REGEX_PREV.has(ch) && lastTok !== '++' && lastTok !== '--';
  };

  while (i < n) {
    const c = src[i];
    const cc = src.charCodeAt(i);

    if (cc === 32 || cc === 9 || cc === 13) { i++; continue; }
    if (cc === 10) {
      tokens.push({ k: 'nl', t: '\n' });
      lastKind = 'p'; lastTok = '\n';
      i++; continue;
    }

    if (c === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl; continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) break;
      if (src.slice(i + 2, end).includes('\n')) {
        tokens.push({ k: 'nl', t: '\n' });
        lastKind = 'p'; lastTok = '\n';
      }
      i = end + 2; continue;
    }

    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') j += 2;
        else if (src[j] === c) { j++; break; }
        else j++;
      }
      const t = src.slice(i, j);
      tokens.push({ k: 'str', t });
      lastKind = 'str'; lastTok = t;
      i = j; continue;
    }

    if (c === '`') {
      let j = i + 1;
      let ed = 0;
      while (j < n) {
        const ch = src[j];
        if (ch === '\\') { j += 2; continue; }
        if (ed === 0 && ch === '`') { j++; break; }
        if (ed === 0 && ch === '$' && src[j + 1] === '{') { ed = 1; j += 2; continue; }
        if (ed > 0) {
          if (ch === '{') ed++;
          else if (ch === '}') ed--;
          else if (ch === '"' || ch === "'") {
            const q = src[j++];
            while (j < n) { if (src[j] === '\\') j += 2; else if (src[j] === q) { j++; break; } else j++; }
            continue;
          } else if (ch === '`') {
            j++;
            let td = 0;
            while (j < n) {
              if (src[j] === '\\') { j += 2; continue; }
              if (td === 0 && src[j] === '`') { j++; break; }
              if (td === 0 && src[j] === '$' && src[j + 1] === '{') { td = 1; j += 2; continue; }
              if (td > 0) { if (src[j] === '{') td++; else if (src[j] === '}') td--; }
              j++;
            }
            continue;
          }
        }
        j++;
      }
      const t = src.slice(i, j);
      tokens.push({ k: 'tpl', t });
      lastKind = 'str'; lastTok = t;
      i = j; continue;
    }

    if (c === '/' && prevAllowsRegex()) {
      let j = i + 1;
      let inClass = false;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        else if (!inClass && src[j] === '/') { j++; break; }
        else if (src[j] === '\n') break;
        j++;
      }
      while (j < n && /[dgimsuvy]/.test(src[j])) j++;
      const t = src.slice(i, j);
      tokens.push({ k: 'rx', t });
      lastKind = 'rx'; lastTok = t;
      i = j; continue;
    }

    if (isIdStart(cc)) {
      let j = i + 1;
      while (j < n && isIdPart(src.charCodeAt(j))) j++;
      const t = src.slice(i, j);
      tokens.push({ k: 'id', t });
      lastKind = 'id'; lastTok = t;
      i = j; continue;
    }

    if ((cc >= 48 && cc <= 57) || (cc === 46 && i + 1 < n && src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57)) {
      let j = i + 1;
      while (j < n) {
        const nc = src.charCodeAt(j);
        if ((nc >= 48 && nc <= 57) || (nc >= 65 && nc <= 90) || (nc >= 97 && nc <= 122) || nc === 46 || nc === 95) j++;
        else if ((nc === 43 || nc === 45) && (src[j - 1] === 'e' || src[j - 1] === 'E')) j++;
        else break;
      }
      const t = src.slice(i, j);
      tokens.push({ k: 'num', t });
      lastKind = 'num'; lastTok = t;
      i = j; continue;
    }

    const s3 = src.slice(i, i + 3);
    if (
      s3 === '===' || s3 === '!==' || s3 === '>>>' || s3 === '...' ||
      s3 === '&&=' || s3 === '||=' || s3 === '??=' || s3 === '**=' || s3 === '<<=' || s3 === '>>='
    ) {
      tokens.push({ k: 'p', t: s3 });
      lastKind = 'p'; lastTok = s3;
      i += 3; continue;
    }
    const s2 = src.slice(i, i + 2);
    if (
      s2 === '=>' || s2 === '==' || s2 === '!=' || s2 === '<=' || s2 === '>=' ||
      s2 === '&&' || s2 === '||' || s2 === '??' || s2 === '++' || s2 === '--' ||
      s2 === '+=' || s2 === '-=' || s2 === '*=' || s2 === '/=' || s2 === '%=' ||
      s2 === '&=' || s2 === '|=' || s2 === '^=' || s2 === '<<' || s2 === '>>' ||
      s2 === '**' || s2 === '?.'
    ) {
      tokens.push({ k: 'p', t: s2 });
      lastKind = 'p'; lastTok = s2;
      i += 2; continue;
    }

    tokens.push({ k: 'p', t: c });
    lastKind = 'p'; lastTok = c;
    i++;
  }
  return tokens;
}

export function splitTemplateParts(tpl) {
  const parts = []; // { raw: string } | { expr: string }
  let i = 0;
  const n = tpl.length;
  let rawStart = 0;
  while (i < n) {
    if (tpl[i] === '\\') { i += 2; continue; }
    if (i > 0 && tpl[i] === '$' && tpl[i + 1] === '{') {
      parts.push({ raw: tpl.slice(rawStart, i) });
      let j = i + 2;
      let depth = 1;
      while (j < n && depth > 0) {
        const ch = tpl[j];
        if (ch === '\\') { j += 2; continue; }
        if (ch === '"' || ch === "'") {
          const q = ch; j++;
          while (j < n) { if (tpl[j] === '\\') j += 2; else if (tpl[j] === q) { j++; break; } else j++; }
          continue;
        }
        if (ch === '`') {
          j++;
          let td = 0;
          while (j < n) {
            if (tpl[j] === '\\') { j += 2; continue; }
            if (td === 0 && tpl[j] === '`') { j++; break; }
            if (td === 0 && tpl[j] === '$' && tpl[j + 1] === '{') { td = 1; j += 2; continue; }
            if (td > 0) { if (tpl[j] === '{') td++; else if (tpl[j] === '}') td--; }
            j++;
          }
          continue;
        }
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
        j++;
      }
      parts.push({ expr: tpl.slice(i + 2, j - 1) });
      rawStart = j;
      i = j;
      continue;
    }
    i++;
  }
  if (rawStart < n) parts.push({ raw: tpl.slice(rawStart) });
  return parts;
}

const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$';
const ALPHA_LEN = ALPHABET.length;
export function makeShortNameGen(usedSet) {
  let counter = 0;
  return function nextName() {
    while (true) {
      let idx = counter++;
      let name = '';
      if (idx < ALPHA_LEN) {
        name = ALPHABET[idx];
      } else {
        idx -= ALPHA_LEN;
        let v = idx;
        name = ALPHABET[v % ALPHA_LEN];
        v = Math.floor(v / ALPHA_LEN);
        while (v >= 0) {
          name = ALPHABET[v % ALPHA_LEN] + name;
          v = Math.floor(v / ALPHA_LEN) - 1;
          if (v < 0) break;
        }
      }
      if (!JS_KEYWORDS.has(name) && !usedSet.has(name)) {
        usedSet.add(name);
        return name;
      }
    }
  };
}

export function nextNonNl(tokens, idx) {
  let j = idx + 1;
  while (j < tokens.length && tokens[j].k === 'nl') j++;
  return j < tokens.length ? tokens[j] : null;
}
export function prevNonNl(tokens, idx) {
  let j = idx - 1;
  while (j >= 0 && tokens[j].k === 'nl') j--;
  return j >= 0 ? tokens[j] : null;
}

const OBJ_LIT_PREV_KW = new Set([
  'return', 'throw', 'yield', 'await', 'in', 'of', 'typeof', 'void', 'delete', 'case',
]);
const BLOCK_PREV_TOK = new Set([
  ';', '}', '=>', 'else', 'try', 'catch', 'finally', 'do', ')',
]);

export function findEnclosingDelim(tokens, idx, stopAtVarDecl = false) {
  let pDepth = 0, bDepth = 0, cDepth = 0;
  for (let k = idx - 1; k >= 0; k--) {
    const kt = tokens[k].t;
    if (kt === ')') pDepth++;
    else if (kt === '(') { if (pDepth > 0) pDepth--; else return { encl: '(', idx: k }; }
    else if (kt === ']') bDepth++;
    else if (kt === '[') { if (bDepth > 0) bDepth--; else return { encl: '[', idx: k }; }
    else if (kt === '}') cDepth++;
    else if (kt === '{') { if (cDepth > 0) cDepth--; else return { encl: '{', idx: k }; }
    else if (stopAtVarDecl && pDepth === 0 && bDepth === 0 && cDepth === 0) {
      if (kt === ';') return { encl: '', idx: -1 };
      if (kt === 'const' || kt === 'let' || kt === 'var') return { encl: kt, idx: k };
    }
  }
  return { encl: '', idx: -1 };
}

export function isClassOpen(tokens, openIdx) {
  const prevIdx = findPrevNonNlIdx(tokens, openIdx);
  if (prevIdx < 0) return false;
  const pt = tokens[prevIdx].t;
  if (pt === 'class') return true;
  if (tokens[prevIdx].k === 'id') {
    const ppIdx = findPrevNonNlIdx(tokens, prevIdx);
    if (ppIdx >= 0 && (tokens[ppIdx].t === 'class' || tokens[ppIdx].t === 'extends')) return true;
  }
  return false;
}

export function isBindingBracket(tokens, bracketIdx, braceCache) {
  const prevIdx = findPrevNonNlIdx(tokens, bracketIdx);
  if (prevIdx < 0) return false;
  const pt = tokens[prevIdx].t;
  if (pt === 'const' || pt === 'let' || pt === 'var') return true;
  if (pt === '(' && isParamListOpen(tokens, prevIdx)) return true;
  if (pt === ':') {
    const { encl, idx } = findEnclosingDelim(tokens, prevIdx);
    if (encl === '{' && classifyBrace(tokens, idx, braceCache) === 'destr') return true;
  }
  if (pt === '[') return isBindingBracket(tokens, prevIdx, braceCache);
  if (pt === ',') {
    const { encl, idx } = findEnclosingDelim(tokens, prevIdx, true);
    if (encl === 'const' || encl === 'let' || encl === 'var') return true;
    if (encl === '(' && isParamListOpen(tokens, idx)) return true;
    if (encl === '[') return isBindingBracket(tokens, idx, braceCache);
  }
  return false;
}

/**
 * Classify a `{` token at `openIdx` as:
 *   'destr'   - binding destructuring pattern (const/let/var/param)
 *   'obj'     - object literal or assignment destructuring
 *   'class'   - class body
 *   'block'   - statement/function/switch block
 *   'unknown' - ambiguous (caller must treat conservatively)
 */
export function classifyBrace(tokens, openIdx, cache) {
  if (openIdx < 0 || tokens[openIdx].t !== '{') return 'unknown';
  if (cache.has(openIdx)) return cache.get(openIdx);
  // Guard against accidental cycles
  cache.set(openIdx, 'unknown');

  const prevIdx = findPrevNonNlIdx(tokens, openIdx);
  let res = 'unknown';

  if (prevIdx < 0) {
    res = 'block';
  } else {
    const prev = tokens[prevIdx];
    const pt = prev.t;
    if (pt === 'const' || pt === 'let' || pt === 'var') {
      res = 'destr';
    } else if (BLOCK_PREV_TOK.has(pt)) {
      res = 'block';
    } else if (isClassOpen(tokens, openIdx)) {
      res = 'class';
    } else if (prev.k === 'id') {
      res = OBJ_LIT_PREV_KW.has(pt) ? 'obj' : 'block';
    } else if (pt === '(') {
      res = isParamListOpen(tokens, prevIdx) ? 'destr' : 'obj';
    } else if (pt === '[') {
      res = isBindingBracket(tokens, prevIdx, cache) ? 'destr' : 'obj';
    } else if (pt === ',') {
      const { encl, idx } = findEnclosingDelim(tokens, prevIdx, true);
      if (encl === 'const' || encl === 'let' || encl === 'var') res = 'destr';
      else if (encl === '(') res = isParamListOpen(tokens, idx) ? 'destr' : 'obj';
      else if (encl === '[') res = isBindingBracket(tokens, idx, cache) ? 'destr' : 'obj';
      else if (encl === '{') {
        const pk = classifyBrace(tokens, idx, cache);
        res = (pk === 'destr' || pk === 'obj') ? 'obj' : 'unknown';
      } else {
        res = 'obj';
      }
    } else if (pt === ':') {
      // Distinguish ternary (`? ... : {`), object/destr property (`{ k: {`), and label/case (`lbl: {`)
      let isTernary = false;
      let pD = 0, bD = 0, cD = 0;
      for (let k = prevIdx - 1; k >= 0; k--) {
        const kt = tokens[k].t;
        if (kt === ')') pD++;
        else if (kt === '(') { if (pD > 0) pD--; else break; }
        else if (kt === ']') bD++;
        else if (kt === '[') { if (bD > 0) bD--; else break; }
        else if (kt === '}') cD++;
        else if (kt === '{') { if (cD > 0) cD--; else break; }
        else if (pD === 0 && bD === 0 && cD === 0) {
          if (kt === '?') { isTernary = true; break; }
          if (kt === ';' || kt === ',' || kt === 'case' || kt === 'default') break;
        }
      }
      if (isTernary) {
        res = 'obj';
      } else {
        const { encl, idx } = findEnclosingDelim(tokens, prevIdx);
        if (encl === '{') {
          const pk = classifyBrace(tokens, idx, cache);
          if (pk === 'destr') res = 'destr';
          else if (pk === 'obj') res = 'obj';
          else res = 'block';
        } else if (encl === '(' || encl === '[') {
          res = 'obj';
        } else {
          res = 'block';
        }
      }
    } else {
      // Expression operator (=, ?, &&, ||, ??, ..., +, -, etc.)
      res = 'obj';
    }
  }

  cache.set(openIdx, res);
  return res;
}

export function findPrevNonNlIdx(tokens, idx) {
  let j = idx - 1;
  while (j >= 0 && tokens[j].k === 'nl') j--;
  return j;
}

export function isParamListOpen(tokens, openIdx) {
  if (openIdx < 0 || tokens[openIdx].t !== '(') return false;
  const before = prevNonNl(tokens, openIdx);
  if (before && (before.t === 'catch' || before.t === 'function')) return true;
  // Find matching `)`
  let d = 0, j = openIdx;
  while (j < tokens.length) {
    if (tokens[j].t === '(') d++;
    else if (tokens[j].t === ')') { d--; if (d === 0) break; }
    j++;
  }
  const after = nextNonNl(tokens, j);
  if (!after) return false;
  if (after.t === '=>') return true;
  if (after.t === '{') {
    if (before && (before.t === 'if' || before.t === 'while' || before.t === 'for' || before.t === 'switch' || before.t === 'with')) {
      return false;
    }
    const beforeIdx = findPrevNonNlIdx(tokens, openIdx);
    const beforeBefore = beforeIdx > 0 ? prevNonNl(tokens, beforeIdx) : null;
    if (beforeBefore && (beforeBefore.t === '.' || beforeBefore.t === '?.')) return false;
    return true;
  }
  return false;
}

export function needsSpace(a, ak, b, bk) {
  const aWord = ak === 'id' || ak === 'num';
  const bWord = bk === 'id' || bk === 'num';
  if (aWord && bWord) return true;
  const ac = a[a.length - 1];
  const bc = b[0];
  if ((ac === '+' && bc === '+') || (ac === '-' && bc === '-')) return true;
  if (ac === '/' && (bc === '/' || bc === '*')) return true;
  if (ak === 'num' && bc === '.') return true;
  if (a === 'in' || a === 'of' || a === 'instanceof') return bWord || bk === 'str' || bk === 'rx';
  return false;
}
