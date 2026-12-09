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

function analyzeTokens(tokens, allIdents, declared, forbidden, freq) {
  // Recursively collect template expression tokens too
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.k === 'tpl' && tk.t.includes('${')) {
      const parts = splitTemplateParts(tk.t);
      for (const p of parts) {
        if (p.expr !== undefined) {
          analyzeTokens(tokenize(p.expr), allIdents, declared, forbidden, freq);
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
    if (nt === '(' && (pt === '{' || pt === '}' || pt === ';' || pt === ',' || pt === 'static' || pt === 'async' || pt === 'get' || pt === 'set' || !prev)) {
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

    // Potential object literal shorthand or destructuring shorthand inside `{ ... }`!
    // If preceded by `{` or `,` and followed by `,` or `}` or `=`, it might be `{ foo }` or `const { foo } = x`!
    // Exception: `const { a: foo } = x` has `pt === ':'` (safe!), `function f(a, foo)` is inside `( )` not `{ }`.
    if ((pt === '{' || pt === ',') && (nt === ',' || nt === '}' || nt === '=')) {
      // Check enclosing delimiter (walk backwards matching brackets)
      let pDepth = 0, bDepth = 0, cDepth = 0;
      let encl = '';
      for (let k = i - 1; k >= 0; k--) {
        const kt = tokens[k].t;
        if (kt === ')') pDepth++;
        else if (kt === '(') { if (pDepth > 0) pDepth--; else { encl = '('; break; } }
        else if (kt === ']') bDepth++;
        else if (kt === '[') { if (bDepth > 0) bDepth--; else { encl = '['; break; } }
        else if (kt === '}') cDepth++;
        else if (kt === '{') { if (cDepth > 0) cDepth--; else { encl = '{'; break; } }
      }
      if (encl === '{') {
        // Inside `{ ... }` with no `key:` prefix -> shorthand object property or destructuring key! Forbid!
        forbidden.add(name);
        continue;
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
      // Multi-var decl `let a = 1, b = 2`, array destructuring `const [a, b] = ...`, or function param `(a, b, ...c)`
      let pDepth = 0, bDepth = 0, cDepth = 0;
      let enclIdx = -1, encl = '';
      for (let k = i - 1; k >= 0; k--) {
        const kt = tokens[k].t;
        if (kt === ')') pDepth++;
        else if (kt === '(') { if (pDepth > 0) pDepth--; else { encl = '('; enclIdx = k; break; } }
        else if (kt === ']') bDepth++;
        else if (kt === '[') { if (bDepth > 0) bDepth--; else { encl = '['; enclIdx = k; break; } }
        else if (kt === '}') cDepth++;
        else if (kt === '{') { if (cDepth > 0) cDepth--; else { encl = '{'; enclIdx = k; break; } }
        else if (pDepth === 0 && bDepth === 0 && cDepth === 0 && (kt === ';' || kt === 'const' || kt === 'let' || kt === 'var')) {
          if (kt !== ';') { encl = kt; enclIdx = k; }
          break;
        }
      }
      if (encl === 'const' || encl === 'let' || encl === 'var') {
        if (nt === '=' || nt === ',' || nt === ';' || nt === ')' || nt === 'in' || nt === 'of' || !next) {
          declared.add(name);
        }
      } else if (encl === '[' && enclIdx >= 0) {
        const beforeArr = prevNonNl(tokens, enclIdx);
        if (beforeArr && (beforeArr.t === 'const' || beforeArr.t === 'let' || beforeArr.t === 'var')) {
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
      // Check `const { a: localAlias } = ...`
      let cDepth = 0, enclIdx = -1;
      for (let k = i - 1; k >= 0; k--) {
        const kt = tokens[k].t;
        if (kt === '}') cDepth++;
        else if (kt === '{') { if (cDepth > 0) cDepth--; else { enclIdx = k; break; } }
      }
      if (enclIdx >= 0) {
        const beforeObj = prevNonNl(tokens, enclIdx);
        if (beforeObj && (beforeObj.t === 'const' || beforeObj.t === 'let' || beforeObj.t === 'var') && (nt === ',' || nt === '}' || nt === '=')) {
          declared.add(name);
        }
      }
    } else if (nt === '=>') {
      // Single-arg arrow function `x => ...`
      declared.add(name);
    }

    freq.set(name, (freq.get(name) || 0) + 1);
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
  const freq = new Map();

  analyzeTokens(tokens, allIdents, declared, forbidden, freq);

  const candidates = [];
  for (const name of declared) {
    if (forbidden.has(name) || JS_KEYWORDS.has(name)) continue;
    if (name.startsWith('__m') || name.startsWith('_c')) continue;
    const f = freq.get(name) || 0;
    // Only rename if it actually saves bytes (len >= 2 and freq >= 2, or len >= 4)
    if ((name.length >= 2 && f >= 2) || name.length >= 4) {
      candidates.push({ name, score: f * (name.length - 1) });
    }
  }
  candidates.sort((a, b) => b.score - a.score);

  const used = new Set(allIdents);
  const nextShort = makeShortNameGen(used);
  const renameMap = new Map();
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i].name;
    const short = nextShort();
    if (short.length < cand.length) {
      renameMap.set(cand, short);
    }
  }

  if (renameMap.size === 0) return code;
  return rewriteTokens(tokens, renameMap);
}
