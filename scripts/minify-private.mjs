// Zero-dependency conservative mangler for single-underscore internal property/method identifiers.
import {
  JS_KEYWORDS, tokenize, splitTemplateParts, nextNonNl, prevNonNl,
  findEnclosingDelim, classifyBrace, needsSpace,
} from './minify-tokenize.mjs';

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

function isDynamicComputedBracket(tokens, openIdx) {
  let depth = 0;
  let innerCount = 0;
  let firstInner = null;
  for (let j = openIdx; j < tokens.length; j++) {
    const t = tokens[j];
    if (t.k === 'nl') continue;
    if (t.t === '[') {
      depth++;
      if (depth === 1) continue;
    } else if (t.t === ']') {
      depth--;
      if (depth === 0) break;
    }
    if (depth >= 1) {
      innerCount++;
      if (innerCount === 1) firstInner = t;
    }
  }
  return !(innerCount === 1 && firstInner && firstInner.k === 'str');
}

function analyzePrivateTokens(tokens, allIdents, propFreq, noMangle, state) {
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
          else analyzePrivateTokens(tokenize(p.expr), allIdents, propFreq, noMangle, state);
        }
      } else {
        collectStringPrivates(tk.t, noMangle);
      }
      continue;
    }
    if (tk.k !== 'id') continue;

    if (tk.t === 'this' || tk.t === 'super') {
      let j = i + 1;
      while (j < tokens.length && tokens[j].k === 'nl') j++;
      if (j < tokens.length && tokens[j].t === '[' && isDynamicComputedBracket(tokens, j)) {
        state.hasDynamicBracket = true;
      }
    }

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
export function manglePrivateProps(code, extraNoMangle = new Set(), preTokens = null) {
  const tokens = preTokens || tokenize(code);
  const allIdents = new Set();
  const propFreq = new Map();
  const noMangle = new Set(PRIVATE_DENYLIST);
  for (const x of extraNoMangle) noMangle.add(x);

  const state = { hasDynamicBracket: false };
  analyzePrivateTokens(tokens, allIdents, propFreq, noMangle, state);
  if (state.hasDynamicBracket) return code;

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
