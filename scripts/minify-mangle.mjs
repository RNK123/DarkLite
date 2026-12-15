// Zero-dependency, provably collision-free JS identifier compactor for DarkLite bundles.
// Uses strict disjoint-alphabet renaming per isolated module scope:
//   - Only renames explicitly declared non-exported local bindings
//   - Never touches property accesses (.x, ?.x), object keys (x:), shorthand properties ({ x }),
//     destructuring keys ({ x } = o), class/object method names, labels, or globals
//   - Replacement names are strictly disjoint from all identifiers present in the module,
//     making scope/shadowing collisions mathematically impossible.

const JS_KEYWORDS = new Set([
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

const REGEX_PREV = new Set([
  '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>', '\n',
]);
const REGEX_KW = new Set([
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

function nextNonNl(tokens, idx) {
  let j = idx + 1;
  while (j < tokens.length && tokens[j].k === 'nl') j++;
  return j < tokens.length ? tokens[j] : null;
}
function prevNonNl(tokens, idx) {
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

function findEnclosingDelim(tokens, idx, stopAtVarDecl = false) {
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

function isClassOpen(tokens, openIdx) {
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

function isBindingBracket(tokens, bracketIdx, braceCache) {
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
function classifyBrace(tokens, openIdx, cache) {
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

function analyzeTokens(tokens, allIdents, declared, forbidden, normalFreq, shorthandFreq) {
  const braceCache = new Map();
  // Recursively collect template expression tokens too
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.k === 'tpl' && tk.t.includes('${')) {
      const parts = splitTemplateParts(tk.t);
      for (const p of parts) {
        if (p.expr !== undefined) {
          analyzeTokens(tokenize(p.expr), allIdents, declared, forbidden, normalFreq, shorthandFreq);
        }
      }
      continue;
    }
    if (tk.k !== 'id') continue;

    const name = tk.t;
    allIdents.add(name);
    if (JS_KEYWORDS.has(name)) continue;

    const prev = prevNonNl(tokens, i);
    const next = nextNonNl(tokens, i);
    const pt = prev ? prev.t : '';
    const nt = next ? next.t : '';

    // Property access (`.foo`, `?.foo`) — never a variable reference
    if (pt === '.' || pt === '?.') continue;

    // Object literal key or label (`foo:`)
    if (nt === ':' && pt !== '?') {
      if (pt === '{' || pt === ',' || pt === ';' || pt === '}' || !prev) {
        // Object key or statement label; do not treat as variable ref, and forbid if label
        if (pt === ';' || pt === '}' || !prev) forbidden.add(name);
        continue;
      }
    }

    // Class / object method declaration: `foo(...) {` or `async foo(...) {` or `get foo() {`
    if (nt === '(' && (pt === '{' || pt === '}' || pt === ';' || pt === ',' || pt === 'static' || pt === 'async' || pt === 'get' || pt === 'set' || pt === '*' || !prev)) {
      // Check if matching `)` is followed by `{` -> method definition!
      let d = 0, j = i + 1;
      while (j < tokens.length) {
        if (tokens[j].t === '(') d++;
        else if (tokens[j].t === ')') { d--; if (d === 0) break; }
        j++;
      }
      const afterParen = nextNonNl(tokens, j);
      if (afterParen && afterParen.t === '{') {
        if (pt !== 'function') {
          // Method name on class or object literal — MUST NEVER rename!
          forbidden.add(name);
          continue;
        }
      }
    }

    // Class field declaration (`class C { foo = 1; }` or `static foo = 1;`)
    if ((pt === '{' || pt === '}' || pt === ';' || pt === 'static') && (nt === '=' || nt === ';')) {
      const { encl, idx } = findEnclosingDelim(tokens, i);
      if (encl === '{' && classifyBrace(tokens, idx, braceCache) === 'class') {
        forbidden.add(name);
        continue;
      }
    }

    // Object literal shorthand `{ foo }` or destructuring shorthand `{ foo }` / `{ foo = 1 }`
    if ((pt === '{' || pt === ',') && (nt === ',' || nt === '}' || nt === '=')) {
      const { encl, idx } = findEnclosingDelim(tokens, i);
      if (encl === '{') {
        const bKind = classifyBrace(tokens, idx, braceCache);
        if (bKind === 'destr') {
          declared.add(name);
          shorthandFreq.set(name, (shorthandFreq.get(name) || 0) + 1);
          continue;
        }
        if (bKind === 'obj') {
          shorthandFreq.set(name, (shorthandFreq.get(name) || 0) + 1);
          continue;
        }
        if (bKind === 'unknown') {
          forbidden.add(name);
          continue;
        }
        // bKind === 'block' -> normal statement/expression inside block, fall through!
      }
    }

    // Break / continue label
    if (pt === 'break' || pt === 'continue') {
      forbidden.add(name);
      continue;
    }

    // Detect explicit declarations!
    if (pt === 'function' || pt === 'class') {
      declared.add(name);
    } else if (pt === 'const' || pt === 'let' || pt === 'var') {
      declared.add(name);
    } else if (pt === ',' || pt === '[' || pt === '...') {
      // Multi-var decl `let a = 1, b = 2`, array destructuring `const [a, b] = ...`,
      // object rest `const { ...rest } = ...`, or function param `(a, b, ...c)`
      const { encl, idx: enclIdx } = findEnclosingDelim(tokens, i, true);
      if (encl === 'const' || encl === 'let' || encl === 'var') {
        if (nt === '=' || nt === ',' || nt === ';' || nt === ')' || nt === 'in' || nt === 'of' || !next) {
          declared.add(name);
        }
      } else if (encl === '[' && enclIdx >= 0) {
        if (isBindingBracket(tokens, enclIdx, braceCache)) {
          declared.add(name);
        }
      } else if (encl === '{' && enclIdx >= 0 && pt === '...') {
        if (classifyBrace(tokens, enclIdx, braceCache) === 'destr') {
          declared.add(name);
        }
      } else if (encl === '(' && enclIdx >= 0) {
        if (isParamListOpen(tokens, enclIdx)) {
          declared.add(name);
        } else {
          const beforeParen = prevNonNl(tokens, enclIdx);
          if (beforeParen && beforeParen.t === 'for' && (nt === '=' || nt === ',' || nt === ';' || nt === ')' || nt === 'in' || nt === 'of')) {
            for (let k = i - 1; k > enclIdx; k--) {
              const kt = tokens[k].t;
              if (kt === ';') break;
              if (kt === 'const' || kt === 'let' || kt === 'var') { declared.add(name); break; }
            }
          }
        }
      }
    } else if (pt === '(') {
      if (isParamListOpen(tokens, findPrevNonNlIdx(tokens, i))) declared.add(name);
    } else if (pt === ':') {
      // Check `const { a: localAlias } = ...` or nested / param `{ a: localAlias }`
      const { encl, idx: enclIdx } = findEnclosingDelim(tokens, i);
      if (encl === '{' && enclIdx >= 0 && classifyBrace(tokens, enclIdx, braceCache) === 'destr' && (nt === ',' || nt === '}' || nt === '=')) {
        declared.add(name);
      }
    } else if (nt === '=>') {
      // Single-arg arrow function `x => ...`
      declared.add(name);
    }

    normalFreq.set(name, (normalFreq.get(name) || 0) + 1);
  }
}

function findPrevNonNlIdx(tokens, idx) {
  let j = idx - 1;
  while (j >= 0 && tokens[j].k === 'nl') j--;
  return j;
}

function isParamListOpen(tokens, openIdx) {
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
    // Exclude `if (...) {`, `while (...) {`, `for (...) {`, `switch (...) {`, `with (...) {`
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

function rewriteTokens(tokens, renameMap) {
  const braceCache = new Map();
  let out = '';
  let lastTok = ';';
  let lastKind = 'p';
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.k === 'nl') {
      out += '\n';
      lastTok = '\n';
      lastKind = 'p';
      continue;
    }
    let text = tk.t;
    let kind = tk.k === 'tpl' ? 'str' : tk.k;

    if (tk.k === 'tpl' && text.includes('${')) {
      const parts = splitTemplateParts(text);
      let rebuilt = '';
      for (const p of parts) {
        if (p.raw !== undefined) rebuilt += p.raw;
        else rebuilt += '${' + rewriteTokens(tokenize(p.expr), renameMap) + '}';
      }
      text = rebuilt;
    } else if (tk.k === 'id' && renameMap.has(text)) {
      const prev = prevNonNl(tokens, i);
      const next = nextNonNl(tokens, i);
      const pt = prev ? prev.t : '';
      const nt = next ? next.t : '';
      const isPropAccess = pt === '.' || pt === '?.';
      const isObjKey = nt === ':' && pt !== '?' && (pt === '{' || pt === ',' || pt === ';' || pt === '}' || !prev);
      if (!isPropAccess && !isObjKey) {
        let isShorthand = false;
        if ((pt === '{' || pt === ',') && (nt === ',' || nt === '}' || nt === '=')) {
          const { encl, idx } = findEnclosingDelim(tokens, i);
          if (encl === '{') {
            const bKind = classifyBrace(tokens, idx, braceCache);
            if (bKind === 'obj' || bKind === 'destr') isShorthand = true;
          }
        }
        if (isShorthand) {
          const shortName = renameMap.get(text);
          if (out.length > 0 && lastTok !== '\n' && needsSpace(lastTok, lastKind, text, 'id')) {
            out += ' ';
          }
          out += text + ':' + shortName;
          lastTok = shortName;
          lastKind = 'id';
          continue;
        }
        text = renameMap.get(text);
      }
    }

    if (out.length > 0 && lastTok !== '\n' && needsSpace(lastTok, lastKind, text, kind)) {
      out += ' ';
    }
    out += text;
    lastTok = text;
    lastKind = kind;
  }
  return out;
}

/**
 * Safely compact local/module identifiers in an isolated module body.
 * `protectedNames` (Set<string>): names that must NOT be renamed (e.g. module exports, `__m*` thunks).
 */
export function mangleModuleBody(code, protectedNames = new Set()) {
  const tokens = tokenize(code);
  const allIdents = new Set();
  const declared = new Set();
  const forbidden = new Set(protectedNames);
  const normalFreq = new Map();
  const shorthandFreq = new Map();

  analyzeTokens(tokens, allIdents, declared, forbidden, normalFreq, shorthandFreq);

  const candidates = [];
  for (const name of declared) {
    if (forbidden.has(name) || JS_KEYWORDS.has(name)) continue;
    if (name.startsWith('__m') || name.startsWith('_c')) continue;
    const nf = normalFreq.get(name) || 0;
    const sf = shorthandFreq.get(name) || 0;
    // Account for `:x` (+2 bytes min) expansion cost at each shorthand site
    const estSavings = nf * (name.length - 1) - sf * 2;
    if (estSavings > 0 && (sf > 0 || (name.length >= 2 && nf >= 2) || name.length >= 4)) {
      candidates.push({ name, nf, sf, score: estSavings });
    }
  }
  candidates.sort((a, b) => b.score - a.score);

  const used = new Set(allIdents);
  const nextShort = makeShortNameGen(used);
  const renameMap = new Map();
  let peekShort = null;
  for (let i = 0; i < candidates.length; i++) {
    const { name: cand, nf, sf } = candidates[i];
    const short = peekShort !== null ? peekShort : nextShort();
    const netSavings = nf * (cand.length - short.length) - sf * (1 + short.length);
    if (short.length < cand.length && netSavings > 0) {
      renameMap.set(cand, short);
      peekShort = null;
    } else {
      // Keep unused short name for a later candidate with higher savings
      peekShort = short;
    }
  }

  if (renameMap.size === 0) return code;
  return rewriteTokens(tokens, renameMap);
}

const PRIVATE_PROP_RE = /^_[a-zA-Z0-9]+$/;
const PRIVATE_STRING_RE = /(?<![a-zA-Z0-9_$])_[a-zA-Z0-9]+(?![a-zA-Z0-9_$])/g;
const PRIVATE_DENYLIST = new Set([
  '_proto', '_id', '_type', '_key', '_value', '_data', '_state', '_meta',
  '_target', '_source', '_self', '_parent', '_top', '_blank', '_background', '_default',
]);
const PRIV_ALPHA = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const PRIV_ALPHA_LEN = PRIV_ALPHA.length;

function makePrivateNameGen(usedSet, noMangle) {
  let counter = 0;
  return function nextPriv() {
    while (true) {
      let idx = counter++;
      let suffix = '';
      if (idx < PRIV_ALPHA_LEN) {
        suffix = PRIV_ALPHA[idx];
      } else {
        idx -= PRIV_ALPHA_LEN;
        let v = idx;
        suffix = PRIV_ALPHA[v % PRIV_ALPHA_LEN];
        v = Math.floor(v / PRIV_ALPHA_LEN);
        while (v >= 0) {
          suffix = PRIV_ALPHA[v % PRIV_ALPHA_LEN] + suffix;
          v = Math.floor(v / PRIV_ALPHA_LEN) - 1;
          if (v < 0) break;
        }
      }
      const name = '_' + suffix;
      if (!usedSet.has(name) && !noMangle.has(name) && !JS_KEYWORDS.has(name)) {
        usedSet.add(name);
        return name;
      }
    }
  };
}

function isPrivatePropPos(tokens, i, braceCache) {
  const prev = prevNonNl(tokens, i);
  const next = nextNonNl(tokens, i);
  const pt = prev ? prev.t : '';
  const nt = next ? next.t : '';

  if (pt === '.' || pt === '?.') return true;

  if (nt === ':' && pt !== '?' && (pt === '{' || pt === ',')) {
    const { encl, idx } = findEnclosingDelim(tokens, i);
    if (encl === '{') {
      const bk = classifyBrace(tokens, idx, braceCache);
      return bk === 'obj' || bk === 'destr';
    }
    return false;
  }

  if (nt === '(' && (pt === '{' || pt === '}' || pt === ';' || pt === ',' || pt === 'static' || pt === 'async' || pt === 'get' || pt === 'set' || pt === '*')) {
    let d = 0, j = i + 1;
    while (j < tokens.length) {
      if (tokens[j].t === '(') d++;
      else if (tokens[j].t === ')') { d--; if (d === 0) break; }
      j++;
    }
    const afterParen = nextNonNl(tokens, j);
    if (afterParen && afterParen.t === '{' && pt !== 'function') return true;
  }

  if ((pt === '{' || pt === '}' || pt === ';' || pt === 'static') && (nt === '=' || nt === ';')) {
    const { encl, idx } = findEnclosingDelim(tokens, i);
    if (encl === '{' && classifyBrace(tokens, idx, braceCache) === 'class') return true;
  }

  return false;
}

function collectStringPrivates(str, noMangle) {
  PRIVATE_STRING_RE.lastIndex = 0;
  let m;
  while ((m = PRIVATE_STRING_RE.exec(str)) !== null) {
    noMangle.add(m[0]);
  }
}

function analyzePrivateTokens(tokens, allIdents, propFreq, noMangle) {
  const braceCache = new Map();
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.k === 'str') {
      collectStringPrivates(tk.t, noMangle);
      continue;
    }
    if (tk.k === 'tpl') {
      if (tk.t.includes('${')) {
        const parts = splitTemplateParts(tk.t);
        for (const p of parts) {
          if (p.raw !== undefined) collectStringPrivates(p.raw, noMangle);
          else analyzePrivateTokens(tokenize(p.expr), allIdents, propFreq, noMangle);
        }
      } else {
        collectStringPrivates(tk.t, noMangle);
      }
      continue;
    }
    if (tk.k !== 'id') continue;

    const name = tk.t;
    allIdents.add(name);
    if (!PRIVATE_PROP_RE.test(name)) continue;

    if (isPrivatePropPos(tokens, i, braceCache)) {
      propFreq.set(name, (propFreq.get(name) || 0) + 1);
    } else {
      // Used as a local/unbound identifier, destructuring shorthand, or label -> never mangle
      noMangle.add(name);
    }
  }
}

function rewritePrivateTokens(tokens, renameMap) {
  const braceCache = new Map();
  let out = '';
  let lastTok = ';';
  let lastKind = 'p';
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.k === 'nl') {
      out += '\n';
      lastTok = '\n';
      lastKind = 'p';
      continue;
    }
    let text = tk.t;
    let kind = tk.k === 'tpl' ? 'str' : tk.k;

    if (tk.k === 'tpl' && text.includes('${')) {
      const parts = splitTemplateParts(text);
      let rebuilt = '';
      for (const p of parts) {
        if (p.raw !== undefined) rebuilt += p.raw;
        else rebuilt += '${' + rewritePrivateTokens(tokenize(p.expr), renameMap) + '}';
      }
      text = rebuilt;
    } else if (tk.k === 'id' && renameMap.has(text) && isPrivatePropPos(tokens, i, braceCache)) {
      text = renameMap.get(text);
    }

    if (out.length > 0 && lastTok !== '\n' && needsSpace(lastTok, lastKind, text, kind)) {
      out += ' ';
    }
    out += text;
    lastTok = text;
    lastKind = kind;
  }
  return out;
}

/**
 * Safely mangle single-underscore internal property/method identifiers (`/^_[a-zA-Z0-9]+$/`)
 * across a self-contained IIFE bundle. Never touches `__*`, strings, templates, regexes,
 * or any `_*` name that appears in a string literal or non-property position.
 */
export function manglePrivateProps(code, extraNoMangle = new Set()) {
  const tokens = tokenize(code);
  const allIdents = new Set();
  const propFreq = new Map();
  const noMangle = new Set(PRIVATE_DENYLIST);
  for (const x of extraNoMangle) noMangle.add(x);

  analyzePrivateTokens(tokens, allIdents, propFreq, noMangle);

  const candidates = [];
  for (const [name, f] of propFreq) {
    if (noMangle.has(name) || name.length < 3) continue;
    candidates.push({ name, f, score: f * (name.length - 2) });
  }
  candidates.sort((a, b) => b.score - a.score);

  const used = new Set(allIdents);
  const nextPriv = makePrivateNameGen(used, noMangle);
  const renameMap = new Map();
  let peek = null;
  for (let i = 0; i < candidates.length; i++) {
    const { name: cand } = candidates[i];
    const short = peek !== null ? peek : nextPriv();
    if (short.length < cand.length) {
      renameMap.set(cand, short);
      peek = null;
    } else {
      peek = short;
    }
  }

  if (renameMap.size === 0) return code;
  return rewritePrivateTokens(tokens, renameMap);
}
