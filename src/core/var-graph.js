// Demand-driven CSS Custom Property (--var) role graph.
// Tracks which roles (BG, TEXT, BORDER, BG_IMG, SHADOW, RGB_*, HSL_*, OKLCH_*) each `--var`
// is actually consumed in, propagates roles backwards across `--a: var(--b)` alias chains,
// and emits ONLY the required shadow `--_dl-*-*` custom properties.

import { ROLE, shadowVarName, isShadowVar } from './constants.js';
import { transformCustomPropValue } from './css-value.js';

const VAR_DEP_RE = /var\(\s*(--(?:\\.|[^\s,()\\])+)/gi;
const WRAPPED_FN_RE = /\b(rgba?|hsla?|oklch|oklab)\(/gi;
const LEADING_VAR_RE = /^var\(\s*(--(?:\\.|[^\s,()\\])+)/i;

function splitTopWsBeforeSlash(body) {
  const out = [];
  let d = 0, start = -1;
  for (let i = 0; i < body.length; i++) {
    const ch = body.charCodeAt(i);
    if (ch === 40) { if (start === -1) start = i; d++; }
    else if (ch === 41) { if (d > 0) d--; }
    else if (d === 0 && ch === 47) { if (start !== -1) { out.push(body.slice(start, i)); start = -1; } break; }
    else if (d === 0 && (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12)) {
      if (start !== -1) { out.push(body.slice(start, i)); start = -1; }
    } else if (start === -1) start = i;
  }
  if (start !== -1) out.push(body.slice(start));
  return out;
}

function extractWrappedDeps(raw, selfName) {
  let wrappedDeps = null;
  WRAPPED_FN_RE.lastIndex = 0;
  let fm;
  while ((fm = WRAPPED_FN_RE.exec(raw)) !== null) {
    const fn = fm[1].toLowerCase();
    const open = fm.index + fm[0].length - 1;
    let depth = 1, p = open + 1;
    while (p < raw.length && depth > 0) {
      const ch = raw.charCodeAt(p);
      if (ch === 40) depth++;
      else if (ch === 41) depth--;
      p++;
    }
    if (depth !== 0) continue;
    const body = raw.slice(open + 1, p - 1).trim();
    const kind = (fn === 'rgb' || fn === 'rgba') ? 1 : (fn === 'hsl' || fn === 'hsla') ? 2 : 3;
    let targetTok = body;
    if (kind === 2) {
      // Split top-level args to distinguish 3-channel `hsl(h, s, l)` / `hsl(h s l)` from triplet `hsl(var(--hsl) / a)`
      const args = [];
      let d = 0, s = 0, hasComma = false;
      for (let i = 0; i < body.length; i++) {
        const ch = body.charCodeAt(i);
        if (ch === 40) d++;
        else if (ch === 41 && d > 0) d--;
        else if (d === 0 && ch === 44) { hasComma = true; args.push(body.slice(s, i).trim()); s = i + 1; }
      }
      if (hasComma) {
        args.push(body.slice(s).trim());
        if (args.length >= 3) targetTok = args[2];
      } else {
        const wParts = splitTopWsBeforeSlash(body);
        if (wParts.length >= 3) targetTok = wParts[2];
      }
    }
    const vm = LEADING_VAR_RE.exec(targetTok);
    if (!vm) continue;
    const dep = vm[1];
    if (dep === selfName || isShadowVar(dep)) continue;
    if (!wrappedDeps) wrappedDeps = [];
    wrappedDeps.push(kind, dep);
  }
  return wrappedDeps;
}
const ROOT_SEL_RE = /^(?::root|html|body|:host)(?:\s*,\s*(?::root|html|body|:host))*$/i;
const DOC_ROOT_SEL_RE = /^(?::root|html)(?:\s*,\s*(?::root|html))*$/i;
const HOST_SEL_RE = /(?:^|,)\s*:host\b/i;
const SCALAR_L_MASK = ROLE.HSL_BG | ROLE.HSL_TEXT | ROLE.HSL_BORDER | ROLE.HSL_SHADOW
  | ROLE.OKLCH_BG | ROLE.OKLCH_TEXT | ROLE.OKLCH_BORDER | ROLE.OKLCH_SHADOW;
const WRAPPED_ROLES = [
  null,
  [ROLE.RGB_BG, ROLE.RGB_TEXT, ROLE.RGB_BORDER, ROLE.RGB_SHADOW],
  [ROLE.HSL_BG, ROLE.HSL_TEXT, ROLE.HSL_BORDER, ROLE.HSL_SHADOW],
  [ROLE.OKLCH_BG, ROLE.OKLCH_TEXT, ROLE.OKLCH_BORDER, ROLE.OKLCH_SHADOW],
];

export class VarGraph {
  constructor() {
    this.roles = new Map();         // varName -> bitmask of demanded ROLE bits (direct + propagated)
    this._directRoles = new Map();  // varName -> bitmask of directly demanded ROLE bits from addUse()
    this.deps = new Map();          // varName -> Set of referenced varNames inside its raw value
    this.defs = new Map();          // varName -> array of { sheetId, seq, selector, wrappers, gKey, raw, important, wrappedDeps }
    this.sheetDefNames = new Map(); // sheetId -> Set<varName> for O(sheetVars) clearSheet()
    this.dirty = false;
    this._propagated = false;
    this._rolesNeedRebuild = false;
    this._cacheKey = '';
    this._cacheGen = 0;
    this.varCount = 0;
    this._seq = 0;
  }

  clearSheet(sheetId) {
    const names = this.sheetDefNames.get(sheetId);
    if (!names) return;
    this.sheetDefNames.delete(sheetId);
    let removedDep = false;
    for (const name of names) {
      const list = this.defs.get(name);
      if (!list) continue;
      let write = 0;
      for (let i = 0; i < list.length; i++) {
        if (list[i].sheetId !== sheetId) list[write++] = list[i];
      }
      if (write === 0) {
        this.defs.delete(name);
        if (this.deps.delete(name)) removedDep = true;
        if (!this._directRoles.has(name)) this.roles.delete(name);
      } else if (write !== list.length) {
        list.length = write;
        if (this.deps.has(name)) {
          const rebuilt = new Set();
          for (let i = 0; i < write; i++) this._collectDeps(list[i].raw, name, list[i].wrappedDeps, rebuilt);
          const prev = this.deps.get(name);
          if (rebuilt.size === 0) {
            this.deps.delete(name);
            removedDep = true;
          } else if (rebuilt.size !== prev.size) {
            this.deps.set(name, rebuilt);
            removedDep = true;
          }
        }
      }
    }
    if (removedDep) this._rolesNeedRebuild = true;
    if (this._invariantMemo) this._invariantMemo.clear();
    this.dirty = true;
    this._lastEmitCss = undefined;
    this._propagated = false;
  }

  _collectDeps(raw, name, wrappedDeps, depSet) {
    let skipPlainDeps = false;
    const firstParen = raw.indexOf('(');
    if (firstParen === -1 || (raw.indexOf('v') === -1 && raw.indexOf('V') === -1)) return depSet;
    if (raw.lastIndexOf('(') !== firstParen) {
      const rt = raw.trim();
      if (/^(?:hsla?|oklch|oklab)\(/i.test(rt) && rt.endsWith(')')) {
        const inner = rt.slice(rt.indexOf('(') + 1, -1).trim();
        const has2Commas = inner.indexOf(',') !== -1 && inner.indexOf(',', inner.indexOf(',') + 1) !== -1;
        if (has2Commas || splitTopWsBeforeSlash(inner).length >= 3) skipPlainDeps = true;
      }
    }
    if (skipPlainDeps) {
      if (wrappedDeps) {
        for (let w = 1; w < wrappedDeps.length; w += 2) {
          if (!depSet) depSet = new Set();
          depSet.add(wrappedDeps[w]);
        }
      }
    } else {
      VAR_DEP_RE.lastIndex = 0;
      let m;
      while ((m = VAR_DEP_RE.exec(raw)) !== null) {
        const dep = m[1];
        if (dep !== name && !isShadowVar(dep)) {
          if (!depSet) depSet = new Set();
          depSet.add(dep);
        }
      }
    }
    return depSet;
  }

  addDef(sheetId, selector, wrappers, name, raw, important) {
    if (isShadowVar(name)) return;
    let list = this.defs.get(name);
    if (!list) {
      list = [];
      this.defs.set(name, list);
    }

    let wrappedDeps = null;
    const firstParen = raw.indexOf('(');
    if (firstParen !== -1 && (raw.indexOf('v') !== -1 || raw.indexOf('V') !== -1)) {
      if (raw.lastIndexOf('(') !== firstParen) {
        wrappedDeps = extractWrappedDeps(raw, name);
      }
      const depSet = this._collectDeps(raw, name, wrappedDeps, this.deps.get(name) || null);
      if (depSet && !this.deps.has(name)) this.deps.set(name, depSet);
    }

    let wKey = '';
    let gKey = '';
    if (this._lastGKeySheet === sheetId && this._lastGKeySel === selector && this._lastGKeyWrappers === wrappers) {
      wKey = this._lastWKey;
      gKey = this._lastGKey;
    } else {
      wKey = wrappers.length ? wrappers.join('\x01') : '';
      gKey = `${sheetId}\x02${wKey}\x02${selector}`;
      this._lastGKeySheet = sheetId;
      this._lastGKeySel = selector;
      this._lastGKeyWrappers = wrappers;
      this._lastWKey = wKey;
      this._lastGKey = gKey;
    }
    list.push({ sheetId, seq: this._seq++, name, selector, wrappers, wKey, gKey, raw, important, wrappedDeps });

    let sNames = this.sheetDefNames.get(sheetId);
    if (!sNames) {
      sNames = new Set();
      this.sheetDefNames.set(sheetId, sNames);
    }
    sNames.add(name);

    this._propagated = false;
    if (this._invariantMemo) this._invariantMemo.clear();
    if (this.roles.has(name)) {
      this.dirty = true;
    }
  }

  addUse(varName, role) {
    if (isShadowVar(varName)) return;
    const prev = this.roles.get(varName) || 0;
    if (!this._propagated && (prev & role) === role) return;
    if (this._propagated) {
      const prevDirect = this._directRoles.get(varName) || 0;
      if ((prevDirect & role) !== role) this._directRoles.set(varName, prevDirect | role);
      if ((prev & role) === role) return;
    } else {
      this._directRoles.set(varName, prev | role);
    }
    this.roles.set(varName, prev | role);
    this.dirty = true;
    this._propagated = false;
  }

  /**
   * Propagate demanded role bits along `var(--a)` -> `--b` dependency edges (cycle-safe BFS).
   */
  propagate() {
    if (this._rolesNeedRebuild) {
      this._rolesNeedRebuild = false;
      this.roles.clear();
      for (const [name, mask] of this._directRoles) {
        this.roles.set(name, mask);
      }
      this._propagated = false;
    }
    if (this._propagated || this.deps.size === 0) {
      this._propagated = true;
      return;
    }
    const queue = this._propQueue || (this._propQueue = []);
    const inQueue = this._propInQueue || (this._propInQueue = new Set());
    const wrappedSet = this._wrappedSet || (this._wrappedSet = new Set());
    queue.length = 0;
    inQueue.clear();
    for (const [name, mask] of this.roles) {
      if (mask && this.deps.has(name)) {
        queue.push(name);
        inQueue.add(name);
      }
    }
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head];
      inQueue.delete(cur);
      const curMask = this.roles.get(cur) || 0;
      const defs = this.defs.get(cur);
      if (!defs) continue;

      wrappedSet.clear();
      for (let d = 0; d < defs.length; d++) {
        const wDeps = defs[d].wrappedDeps;
        if (!wDeps) continue;
        for (let k = 0; k < wDeps.length; k += 2) {
          const kind = wDeps[k];
          const dep = wDeps[k + 1];
          wrappedSet.add(dep);
          const wr = WRAPPED_ROLES[kind];
          let addMask = 0;
          if (wr) {
            if (curMask & (ROLE.BG | ROLE.BG_IMG)) addMask |= wr[0];
            if (curMask & ROLE.TEXT) addMask |= wr[1];
            if (curMask & ROLE.BORDER) addMask |= wr[2];
            if (curMask & ROLE.SHADOW) addMask |= wr[3];
          }
          if (addMask) {
            const prev = this.roles.get(dep) || 0;
            if ((prev & addMask) !== addMask) {
              this.roles.set(dep, prev | addMask);
              if (this.deps.has(dep) && !inQueue.has(dep)) {
                queue.push(dep);
                inQueue.add(dep);
              }
            }
          }
        }
      }

      const depSet = this.deps.get(cur);
      if (depSet) {
        // Inner var() references inside ROLE.BG_IMG values resolve to ROLE.BG (--_dl-b-*)
        const propMask = (curMask & ROLE.BG_IMG) ? ((curMask & ~ROLE.BG_IMG) | ROLE.BG) : curMask;
        for (const dep of depSet) {
          if (wrappedSet.size > 0 && wrappedSet.has(dep)) continue;
          const prev = this.roles.get(dep) || 0;
          if ((prev & propMask) !== propMask) {
            this.roles.set(dep, prev | propMask);
            if (this.deps.has(dep) && !inQueue.has(dep)) {
              queue.push(dep);
              inQueue.add(dep);
            }
          }
        }
      }
    }
    queue.length = 0;
    inQueue.clear();
    wrappedSet.clear();
    this._propagated = true;
  }

  getSingleRootDef(name) {
    const list = this.defs.get(name);
    if (!list || list.length !== 1) return null;
    const d = list[0];
    if (d.wrappers && d.wrappers.length > 0 && !d.wrappers.every((w) => /^\s*@layer\b/i.test(w))) return null;
    const sel = d.selector ? d.selector.trim() : '';
    if (!sel || !ROOT_SEL_RE.test(sel)) return null;
    return d.raw;
  }

  /**
   * Build the compact shadow-variable CSS text grouped by (wrappers, selector) preserving sheet order.
   */
  emitCss(transformer, opts = null) {
    this.propagate();
    let emitOpts;
    if (!opts) {
      emitOpts = this._emitOpts || (this._emitOpts = { varGraph: this });
    } else if (opts.varGraph === this) {
      emitOpts = opts;
    } else {
      emitOpts = { ...opts, varGraph: this };
    }
    const cacheKey = `${transformer.hash}|${opts && opts.smartIcons ? 1 : 0}|${opts && opts._skipIconFilter ? 1 : 0}|${opts && opts._thinBarShadow ? 1 : 0}`;
    if (!this.dirty && this._lastEmitKey === cacheKey && this._lastEmitCss !== undefined) {
      return this._lastEmitCss;
    }
    if (cacheKey !== this._cacheKey) {
      this._cacheKey = cacheKey;
      this._cacheGen++;
    }
    const cacheGen = this._cacheGen;

    const groups = new Map();
    const pushGroup = (def, declStr) => {
      let entry = groups.get(def.gKey);
      if (!entry) {
        groups.set(def.gKey, { sheetId: def.sheetId, seq: def.seq, wrappers: def.wrappers, wKey: def.wKey, selector: def.selector, body: declStr });
      } else {
        if (def.seq < entry.seq) entry.seq = def.seq;
        entry.body += declStr;
      }
    };
    const evalDefBit = (def, bit) => {
      if (def.wrappedDeps) return transformCustomPropValue(def.raw, bit, transformer, null, emitOpts);
      if (def._cGen !== cacheGen) {
        def._cGen = cacheGen;
        if (def._cMap) def._cMap.clear();
        else def._cMap = new Map();
      }
      let outVal = def._cMap.get(bit);
      if (outVal === undefined) {
        outVal = transformCustomPropValue(def.raw, bit, transformer, null, emitOpts);
        def._cMap.set(bit, outVal);
      }
      return outVal;
    };
    let count = 0;
    const mDef = this._mDef || (this._mDef = []);
    const mBit = this._mBit || (this._mBit = []);
    const mVal = this._mVal || (this._mVal = []);
    const mReset = this._mReset || (this._mReset = []);
    const invariantMemo = this._invariantMemo || (this._invariantMemo = new Map());
    const isInvariantVar = (varName) => {
      const cached = invariantMemo.get(varName);
      if (cached !== undefined) return cached;
      const dList = this.defs.get(varName);
      if (!dList || dList.length === 0) { invariantMemo.set(varName, false); return false; }
      if (dList.length === 1) {
        const d0 = dList[0];
        const inv = d0.wrappers.length === 0 && /^(?::root|html)$/i.test(d0.selector.trim());
        invariantMemo.set(varName, inv);
        return inv;
      }
      let rootRaw = null;
      const lastByGKey = new Map();
      for (let i = 0; i < dList.length; i++) {
        const d = dList[i];
        const prev = lastByGKey.get(d.gKey);
        if (!prev || d.important || !prev.important) lastByGKey.set(d.gKey, d);
        if (d.wrappers.length === 0 && DOC_ROOT_SEL_RE.test(d.selector.trim()) && (!prev || d.important || !prev.important)) rootRaw = d.raw.trim();
      }
      if (rootRaw === null) { invariantMemo.set(varName, false); return false; }
      let inv = true;
      for (const d of lastByGKey.values()) {
        if (d.raw.trim() !== rootRaw) { inv = false; break; }
      }
      invariantMemo.set(varName, inv);
      return inv;
    };
    const hasOnlyInvariantDeps = (varName, rawStr) => {
      const depSet = this.deps.get(varName);
      if (depSet && depSet.size > 0) {
        for (const dep of depSet) {
          if (!isInvariantVar(dep)) return false;
        }
        return true;
      }
      if (rawStr.indexOf('var(') === -1) return true;
      VAR_DEP_RE.lastIndex = 0;
      let vm;
      while ((vm = VAR_DEP_RE.exec(rawStr)) !== null) {
        if (!isInvariantVar(vm[1])) return false;
      }
      return true;
    };

    for (const [name, list] of this.defs) {
      const mask = this.roles.get(name) || 0;
      if (!mask) continue;

      if (list.length === 1) {
        // Fast path (~95% of CSS custom properties have a single definition): zero intermediate row arrays!
        const def = list[0];
        if (!def.wrappedDeps && def._sGen === cacheGen && def._sMask === mask) {
          if (def._sDecl) {
            pushGroup(def, def._sDecl);
            count += def._sCount;
          }
          continue;
        }
        let declStr = '';
        let declCount = 0;
        let lr = null;
        const rawTrim = def.raw.trim();
        let rem = mask;
        while (rem) {
          const bit = rem & -rem;
          rem ^= bit;
          const outVal = evalDefBit(def, bit);
          if (outVal !== null) {
            if ((bit & SCALAR_L_MASK) === 0 || outVal !== rawTrim) {
              declStr += `${shadowVarName(name, bit)}:${outVal}${def.important ? '!important' : ''};`;
              declCount++;
            }
          } else if (bit <= ROLE.SHADOW) {
            if (lr === null) lr = def.raw.trim().toLowerCase();
            if (lr === 'transparent' || lr === 'currentcolor') {
              declStr += `${shadowVarName(name, bit)}:${lr}${def.important ? '!important' : ''};`;
              declCount++;
            }
          }
        }
        if (!def.wrappedDeps) {
          def._sGen = cacheGen;
          def._sMask = mask;
          def._sDecl = declStr;
          def._sCount = declCount;
        }
        if (declStr) {
          pushGroup(def, declStr);
          count += declCount;
        }
        continue;
      }

      // Multi-definition custom property: evaluate real color mask across all defs so cascade resets
      // (`--bg: transparent`, `--shadow: none`) emit only for genuine color/shadow variables.
      let realMask = 0;
      let mLen = 0;
      for (let i = 0; i < list.length; i++) {
        const def = list[i];
        let lr = null;
        let rem = mask;
        while (rem) {
          const bit = rem & -rem;
          rem ^= bit;
          const outVal = evalDefBit(def, bit);
          if (outVal !== null) {
            realMask |= bit;
            mDef[mLen] = i;
            mBit[mLen] = bit;
            mVal[mLen] = outVal;
            mReset[mLen] = 0;
            mLen++;
          } else if (bit <= ROLE.SHADOW) {
            if (lr === null) lr = def.raw.trim().toLowerCase();
            if (lr === 'transparent' || lr === 'currentcolor') {
              mDef[mLen] = i;
              mBit[mLen] = bit;
              mVal[mLen] = lr;
              mReset[mLen] = 1;
              mLen++;
            } else if (lr === 'none' || lr === 'inherit' || lr === 'initial' || lr === 'unset') {
              mDef[mLen] = i;
              mBit[mLen] = bit;
              mVal[mLen] = lr;
              mReset[mLen] = 1;
              mLen++;
            }
          }
        }
      }

      const selTrim = new Array(list.length);
      const rawTrimArr = new Array(list.length);
      for (let i = 0; i < list.length; i++) {
        selTrim[i] = list[i].selector.trim();
        rawTrimArr[i] = list[i].raw.trim();
      }
      // Prune dead same-gKey overrides, no-op scalar roles, same-selector wrapped dupes (`@supports`/`@media`),
      // and static `:root` duplicates (`.theme-light`, `[data-theme=light]`).
      let pruneMask = realMask;
      while (pruneMask) {
        const bit = pruneMask & -pruneMask;
        pruneMask ^= bit;
        // Single-pass: 1) same-(wKey, selector) last-wins; collect changed/static/root state.
        let anyChanged = false;
        let allStatic = true;
        let rootK = -1;
        for (let k = 0; k < mLen; k++) {
          if (mBit[k] !== bit || mVal[k] === null) continue;
          const idx1 = mDef[k];
          const d1 = list[idx1];
          const d1NoAnon = !d1.wrappers.includes('@layer');
          let killed = false;
          for (let j = k + 1; j < mLen; j++) {
            if (mBit[j] !== bit || mVal[j] === null) continue;
            const d2 = list[mDef[j]];
            if ((d2.gKey === d1.gKey || (d1NoAnon && d2.wKey === d1.wKey && d2.selector === d1.selector && (d2.sheetId > d1.sheetId || (d2.sheetId === d1.sheetId && d2.seq > d1.seq)))) &&
                (d2.important || !d1.important)) {
              mVal[k] = null;
              killed = true;
              break;
            }
          }
          if (killed) continue;
          if (!mReset[k]) {
            const rawTrim = rawTrimArr[idx1];
            if (mVal[k] !== rawTrim) anyChanged = true;
            if (allStatic && (rawTrim.indexOf('var(') !== -1 || rawTrim.indexOf('VAR(') !== -1)) allStatic = false;
            if (d1.wrappers.length === 0 && DOC_ROOT_SEL_RE.test(selTrim[idx1])) rootK = k;
          }
        }
        if (!anyChanged && ((bit & SCALAR_L_MASK) !== 0 || allStatic)) {
          for (let k = 0; k < mLen; k++) if (mBit[k] === bit) mVal[k] = null;
          continue;
        }
        // 2. Same-selector unconditional def makes identical wrapped def (`@media`/`@supports`) redundant
        // whenever no differing def for `bit` lies between them in source order.
        if (mLen > 1) {
          for (let k = 0; k < mLen; k++) {
            if (mBit[k] !== bit || mVal[k] === null) continue;
            const idxK = mDef[k];
            const def = list[idxK];
            const sel = selTrim[idxK], val = mVal[k], imp = def.important;
            for (let u = 0; u < mLen; u++) {
              if (u === k || mBit[u] !== bit || mVal[u] === null) continue;
              const idxU = mDef[u];
              const uDef = list[idxU];
              const sameWrap = u < k && uDef.wKey === def.wKey && !def.wrappers.includes('@layer');
              const uncondCovers = def.wrappers.length > 0 && uDef.wrappers.length === 0;
              if ((!sameWrap && !uncondCovers) || selTrim[idxU] !== sel || mVal[u] !== val || uDef.important !== imp) continue;
              const lo = u < k ? u : k, hi = u < k ? k : u;
              let blocked = false;
              for (let j = lo + 1; j < hi; j++) {
                if (mBit[j] === bit && mVal[j] !== null && (mVal[j] !== val || list[mDef[j]].important !== imp)) { blocked = true; break; }
              }
              if (!blocked) { mVal[k] = null; break; }
            }
          }
        }
        // 3. Unconditional `:root` def with static value (or only invariant var() deps) makes
        // identical non-root theme-reset defs (e.g. `.theme-light,[data-theme=light]`) redundant
        // whenever no differing def for `bit` precedes them.
        if (rootK !== -1 && mVal[rootK] !== null) {
          const rootVal = mVal[rootK];
          const rootDef = list[mDef[rootK]];
          const rootImp = rootDef.important;
          if (hasOnlyInvariantDeps(name, rootDef.raw)) {
            let allSame = true;
            for (let k = 0; k < mLen; k++) {
              if (mBit[k] !== bit || mVal[k] === null) continue;
              if (mVal[k] !== rootVal || list[mDef[k]].important !== rootImp) { allSame = false; break; }
            }
            if (allSame) {
              for (let k = 0; k < mLen; k++) if (mBit[k] === bit && k !== rootK && !HOST_SEL_RE.test(list[mDef[k]].selector)) mVal[k] = null;
            }
          }
        }
      }

      for (let k = 0; k < mLen; ) {
        const idx = mDef[k];
        const def = list[idx];
        const imp = def.important ? '!important' : '';
        let declStr = '';
        while (k < mLen && mDef[k] === idx) {
          if (mVal[k] !== null && (!mReset[k] || (realMask & mBit[k]) !== 0)) {
            declStr += `${shadowVarName(name, mBit[k])}:${mVal[k]}${imp};`;
            count++;
          }
          k++;
        }
        if (declStr) pushGroup(def, declStr);
      }
    }
    if (mVal.length > 0) { mDef.length = 0; mBit.length = 0; mVal.length = 0; mReset.length = 0; }

    this.varCount = count;
    this.dirty = false;
    if (groups.size === 0) {
      this._lastEmitKey = cacheKey;
      this._lastEmitCss = '';
      return '';
    }

    const ordered = Array.from(groups.values()).sort((a, b) => (a.sheetId - b.sheetId) || (a.seq - b.seq));
    const parts = [];
    for (let i = 0; i < ordered.length; ) {
      const entry = ordered[i];
      const hasAnonLayer = entry.wrappers.includes('@layer');
      // Skip strictly adjacent byte-identical blocks (both wrapped and unwrapped) when neither has an anon layer.
      if (i > 0 && !hasAnonLayer) {
        const prev = ordered[i - 1];
        if (!prev.wrappers.includes('@layer') && prev.wKey === entry.wKey && prev.selector === entry.selector && prev.body === entry.body) { i++; continue; }
      }
      if (entry.wrappers.length === 0) {
        let body = entry.body;
        let j = i + 1;
        while (!hasAnonLayer && j < ordered.length && ordered[j].wrappers.length === 0 && ordered[j].selector === entry.selector) {
          if (ordered[j].body !== entry.body) body += ordered[j].body;
          j++;
        }
        parts.push(`${entry.selector}{${body}}`);
        i = j;
      } else {
        // Merge strictly adjacent rules sharing identical wrapper stack (NEVER merge anonymous @layer!)
        const wk = entry.wKey;
        let inner = '';
        let j = i;
        while (j < ordered.length && (j === i || (!hasAnonLayer && ordered[j].wKey === wk))) {
          const cur = ordered[j];
          let body = cur.body;
          let k = j + 1;
          while (!hasAnonLayer && k < ordered.length && ordered[k].wKey === wk && ordered[k].selector === cur.selector) {
            if (ordered[k].body !== cur.body) body += ordered[k].body;
            k++;
          }
          inner += `${cur.selector}{${body}}`;
          j = k;
        }
        for (let w = entry.wrappers.length - 1; w >= 0; w--) {
          inner = `${entry.wrappers[w]}{${inner}}`;
        }
        parts.push(inner);
        i = j;
      }
    }
    const out = parts.join('\n');
    this._lastEmitKey = cacheKey;
    this._lastEmitCss = out;
    return out;
  }

  exportSheetDefs(sheetId) {
    const names = this.sheetDefNames.get(sheetId);
    if (!names || names.size === 0) return null;
    const rows = [];
    for (const name of names) {
      const list = this.defs.get(name);
      if (!list) continue;
      for (let i = 0; i < list.length; i++) {
        if (list[i].sheetId === sheetId) rows.push(list[i]);
      }
    }
    if (rows.length === 0) return null;
    rows.sort((a, b) => a.seq - b.seq);
    const out = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const d = rows[i];
      out[i] = d.important ? [d.selector, d.wKey, d.name, d.raw, 1] : [d.selector, d.wKey, d.name, d.raw];
    }
    return out;
  }

  importSheetDefs(sheetId, packed) {
    if (!packed || packed.length === 0) return;
    for (let i = 0; i < packed.length; i++) {
      const item = packed[i];
      const wrappers = item[1] ? item[1].split('\x01') : [];
      this.addDef(sheetId, item[0], wrappers, item[2], item[3], !!item[4]);
    }
  }

  reset() {
    this.roles.clear();
    this._directRoles.clear();
    this.deps.clear();
    this.defs.clear();
    this.sheetDefNames.clear();
    if (this._invariantMemo) this._invariantMemo.clear();
    this.dirty = false;
    this._propagated = false;
    this._rolesNeedRebuild = false;
    this._cacheKey = '';
    this._cacheGen++;
    this.varCount = 0;
    this._seq = 0;
  }
}
