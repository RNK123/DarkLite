// Zero-dependency, provably collision-free JS identifier compactor for DarkLite bundles.
// Uses strict disjoint-alphabet renaming per isolated module scope:
//   - Only renames explicitly declared non-exported local bindings
//   - Never touches property accesses (.x, ?.x), object keys (x:), shorthand properties ({ x }),
//     destructuring keys ({ x } = o), class/object method names, labels, or globals
//   - Replacement names are strictly disjoint from all identifiers present in the module,
//     making scope/shadowing collisions mathematically impossible.
import {
  JS_KEYWORDS, tokenize, splitTemplateParts, makeShortNameGen, nextNonNl, prevNonNl,
  findPrevNonNlIdx, findEnclosingDelim, classifyBrace, isBindingBracket, isParamListOpen, needsSpace,
} from './minify-tokenize.mjs';
import { manglePrivateProps } from './minify-private.mjs';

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
export function mangleModuleBody(code, protectedNames = new Set(), preTokens = null) {
  const tokens = preTokens || tokenize(code);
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
    if (estSavings > 0) {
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

export function minify(code, opts = {}) {
  const tokens = tokenize(code);
  let out = code;
  if (opts.mangle !== false) {
    out = mangleModuleBody(out, opts.protectedNames || new Set(), tokens);
  }
  if (opts.manglePrivate) {
    out = manglePrivateProps(out, opts.extraNoMangle || new Set());
  }
  return out;
}

export { tokenize, splitTemplateParts, needsSpace, makeShortNameGen } from './minify-tokenize.mjs';
export { manglePrivateProps };
