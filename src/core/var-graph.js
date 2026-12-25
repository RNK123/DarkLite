// Demand-driven CSS Custom Property (--var) role graph.
// Tracks which roles (BG, TEXT, BORDER, BG_IMG, SHADOW, RGB_*, HSL_*, OKLCH_*) each `--var`
// is actually consumed in, propagates roles backwards across `--a: var(--b)` alias chains,
// and emits ONLY the required shadow `--_dl-*-*` custom properties.

import { ROLE, shadowVarName, isShadowVar } from './constants.js';
import { transformCustomPropValue } from './css-value.js';

const VAR_DEP_RE = /var\(\s*(--(?:\\.|[^\s,()\\])+)/gi;
const WRAPPED_FN_RE = /\b(rgba?|hsla?|oklch|oklab)\(/gi;
const LEADING_VAR_RE = /^var\(\s*(--(?:\\.|[^\s,()\\])+)/i;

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
      // Split top-level args to distinguish 3-channel `hsl(h, s, l)` from triplet `hsl(var(--hsl) / a)`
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
      }
    }
    if (removedDep) this._rolesNeedRebuild = true;
    this.dirty = true;
    this._propagated = false;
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
      let skipPlainDeps = false;
      if (raw.lastIndexOf('(') !== firstParen) {
        wrappedDeps = extractWrappedDeps(raw, name);
        // Only skip plain deps for Bulma-style 3-channel `hsla?(h, s, l)` where H/S are never rewritten.
        const rt = raw.trim();
        if (wrappedDeps && /^hsla?\(/i.test(rt) && rt.endsWith(')') && rt.indexOf(',') !== -1 && rt.indexOf(',', rt.indexOf(',') + 1) !== -1) {
          skipPlainDeps = true;
        }
      }
      let depSet = this.deps.get(name);
      if (skipPlainDeps) {
        for (let w = 1; w < wrappedDeps.length; w += 2) {
          if (!depSet) { depSet = new Set(); this.deps.set(name, depSet); }
          depSet.add(wrappedDeps[w]);
        }
      } else {
        VAR_DEP_RE.lastIndex = 0;
        let m;
        while ((m = VAR_DEP_RE.exec(raw)) !== null) {
          const dep = m[1];
          if (dep !== name && !isShadowVar(dep)) {
            if (!depSet) {
              depSet = new Set();
              this.deps.set(name, depSet);
            }
            depSet.add(dep);
          }
        }
      }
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
    if (this.roles.has(name)) {
      this.dirty = true;
    }
  }

  addUse(varName, role) {
    if (isShadowVar(varName)) return;
    const prevDirect = this._directRoles.get(varName) || 0;
    if ((prevDirect & role) !== role) {
      this._directRoles.set(varName, prevDirect | role);
    }
    const prev = this.roles.get(varName) || 0;
    if ((prev & role) === role) return;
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

      let wrappedArr = null;
      let wrappedSet = null;
      for (let d = 0; d < defs.length; d++) {
        const wDeps = defs[d].wrappedDeps;
        if (!wDeps) continue;
        for (let k = 0; k < wDeps.length; k += 2) {
          const kind = wDeps[k];
          const dep = wDeps[k + 1];
          if (wrappedSet) {
            wrappedSet.add(dep);
          } else if (!wrappedArr) {
            wrappedArr = [dep];
          } else if (wrappedArr.indexOf(dep) === -1) {
            if (wrappedArr.length >= 8) {
              wrappedSet = new Set(wrappedArr);
              wrappedSet.add(dep);
              wrappedArr = null;
            } else {
              wrappedArr.push(dep);
            }
          }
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
          if (wrappedSet ? wrappedSet.has(dep) : (wrappedArr !== null && wrappedArr.indexOf(dep) !== -1)) continue;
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
    const cacheKey = `${transformer.hash}|${opts && opts.smartIcons ? 1 : 0}`;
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
        const singleBit = (mask & (mask - 1)) === 0;
        let rem = mask;
        while (rem) {
          const bit = rem & -rem;
          rem ^= bit;
          const outVal = singleBit
            ? transformCustomPropValue(def.raw, bit, transformer, null, emitOpts)
            : evalDefBit(def, bit);
          if (outVal !== null) {
            declStr += `${shadowVarName(name, bit)}:${outVal}${def.important ? '!important' : ''};`;
            declCount++;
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
              mReset[mLen] = 0;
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

      for (let k = 0; k < mLen; ) {
        const idx = mDef[k];
        const def = list[idx];
        const imp = def.important ? '!important' : '';
        let declStr = '';
        while (k < mLen && mDef[k] === idx) {
          if (!mReset[k] || (realMask & mBit[k]) !== 0) {
            declStr += `${shadowVarName(name, mBit[k])}:${mVal[k]}${imp};`;
            count++;
          }
          k++;
        }
        if (declStr) pushGroup(def, declStr);
      }
    }
    if (mVal.length > 0) mVal.length = 0;

    this.varCount = count;
    this.dirty = false;
    if (groups.size === 0) return '';

    const ordered = Array.from(groups.values()).sort((a, b) => (a.sheetId - b.sheetId) || (a.seq - b.seq));
    const parts = [];
    for (let i = 0; i < ordered.length; ) {
      const entry = ordered[i];
      if (entry.wrappers.length === 0) {
        parts.push(`${entry.selector}{${entry.body}}`);
        i++;
      } else {
        // Merge strictly adjacent rules sharing identical wrapper stack (NEVER merge anonymous @layer!)
        const wk = entry.wKey;
        const hasAnonLayer = entry.wrappers.includes('@layer');
        let inner = `${entry.selector}{${entry.body}}`;
        let j = i + 1;
        while (!hasAnonLayer && j < ordered.length && ordered[j].wKey === wk) {
          inner += `\n${ordered[j].selector}{${ordered[j].body}}`;
          j++;
        }
        for (let w = entry.wrappers.length - 1; w >= 0; w--) {
          inner = `${entry.wrappers[w]}{${inner}}`;
        }
        parts.push(inner);
        i = j;
      }
    }
    return parts.join('\n');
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
    this.dirty = false;
    this._propagated = false;
    this._rolesNeedRebuild = false;
    this._cacheKey = '';
    this._cacheGen++;
    this.varCount = 0;
    this._seq = 0;
  }
}
