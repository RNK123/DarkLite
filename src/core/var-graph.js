// Demand-driven CSS Custom Property (--var) role graph.
// Tracks which roles (BG, TEXT, BORDER, BG_IMG, SHADOW, RGB_*, HSL_*, OKLCH_*) each `--var`
// is actually consumed in, propagates roles backwards across `--a: var(--b)` alias chains,
// and emits ONLY the required shadow `--_dl-*-*` custom properties.

import { ROLE, shadowVarName, isShadowVar } from './constants.js';
import { transformCustomPropValue } from './css-value.js';

const VAR_DEP_RE = /var\(\s*(--[a-zA-Z0-9_-]+)/gi;
const WRAPPED_VAR_RE = /\b(rgba?|hsla?|oklch)\(\s*var\(\s*(--[a-zA-Z0-9_-]+)/gi;

export class VarGraph {
  constructor() {
    this.roles = new Map();         // varName -> bitmask of demanded ROLE bits
    this.deps = new Map();          // varName -> Set of referenced varNames inside its raw value
    this.defs = new Map();          // varName -> array of { sheetId, seq, selector, wrappers, gKey, raw, important, wrappedDeps }
    this.sheetDefNames = new Map(); // sheetId -> Set<varName> for O(sheetVars) clearSheet()
    this.dirty = false;
    this._propagated = false;
    this.varCount = 0;
    this._seq = 0;
  }

  clearSheet(sheetId) {
    const names = this.sheetDefNames.get(sheetId);
    if (!names) return;
    this.sheetDefNames.delete(sheetId);
    for (const name of names) {
      const list = this.defs.get(name);
      if (!list) continue;
      let write = 0;
      for (let i = 0; i < list.length; i++) {
        if (list[i].sheetId !== sheetId) list[write++] = list[i];
      }
      if (write === 0) {
        this.defs.delete(name);
        this.deps.delete(name);
      } else if (write !== list.length) {
        list.length = write;
      }
    }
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
    if (firstParen !== -1 && (raw.indexOf('v') !== -1 || raw.indexOf('V') !== -1) && (raw.indexOf('var(') !== -1 || raw.indexOf('VAR(') !== -1 || /var\(/i.test(raw))) {
      let depSet = this.deps.get(name);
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
      // Pre-extract wrapped triplet dependencies once at addDef time (never re-run regex during propagate/re-theme)
      if (raw.lastIndexOf('(') !== firstParen) {
        WRAPPED_VAR_RE.lastIndex = 0;
        let fm;
        while ((fm = WRAPPED_VAR_RE.exec(raw)) !== null) {
          const dep = fm[2];
          if (dep === name || isShadowVar(dep)) continue;
          const fn = fm[1].toLowerCase();
          const kind = (fn === 'rgb' || fn === 'rgba') ? 1 : (fn === 'hsl' || fn === 'hsla') ? 2 : fn === 'oklch' ? 3 : 0;
          if (kind) {
            if (!wrappedDeps) wrappedDeps = [];
            wrappedDeps.push(kind, dep);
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
    if (this._propagated || this.deps.size === 0) {
      this._propagated = true;
      return;
    }
    const queue = [];
    for (const [name, mask] of this.roles) {
      if (mask && this.deps.has(name)) queue.push(name);
    }
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head];
      const curMask = this.roles.get(cur) || 0;
      const defs = this.defs.get(cur);
      if (!defs) continue;

      let wrappedSet = null;
      for (let d = 0; d < defs.length; d++) {
        const wDeps = defs[d].wrappedDeps;
        if (!wDeps) continue;
        for (let k = 0; k < wDeps.length; k += 2) {
          const kind = wDeps[k];
          const dep = wDeps[k + 1];
          if (!wrappedSet) wrappedSet = new Set();
          wrappedSet.add(dep);
          let addMask = 0;
          if (kind === 1) {
            if (curMask & (ROLE.BG | ROLE.BG_IMG)) addMask |= ROLE.RGB_BG;
            if (curMask & ROLE.TEXT) addMask |= ROLE.RGB_TEXT;
            if (curMask & ROLE.BORDER) addMask |= ROLE.RGB_BORDER;
            if (curMask & ROLE.SHADOW) addMask |= ROLE.RGB_SHADOW;
          } else if (kind === 2) {
            if (curMask & (ROLE.BG | ROLE.BG_IMG)) addMask |= ROLE.HSL_BG;
            if (curMask & ROLE.TEXT) addMask |= ROLE.HSL_TEXT;
            if (curMask & ROLE.BORDER) addMask |= ROLE.HSL_BORDER;
            if (curMask & ROLE.SHADOW) addMask |= ROLE.HSL_SHADOW;
          } else if (kind === 3) {
            if (curMask & (ROLE.BG | ROLE.BG_IMG)) addMask |= ROLE.OKLCH_BG;
            if (curMask & ROLE.TEXT) addMask |= ROLE.OKLCH_TEXT;
            if (curMask & ROLE.BORDER) addMask |= ROLE.OKLCH_BORDER;
            if (curMask & ROLE.SHADOW) addMask |= ROLE.OKLCH_SHADOW;
          }
          if (addMask) {
            const prev = this.roles.get(dep) || 0;
            if ((prev & addMask) !== addMask) {
              this.roles.set(dep, prev | addMask);
              if (this.deps.has(dep)) queue.push(dep);
            }
          }
        }
      }

      const depSet = this.deps.get(cur);
      if (depSet) {
        for (const dep of depSet) {
          if (wrappedSet && wrappedSet.has(dep)) continue;
          const prev = this.roles.get(dep) || 0;
          if ((prev & curMask) !== curMask) {
            this.roles.set(dep, prev | curMask);
            if (this.deps.has(dep)) queue.push(dep);
          }
        }
      }
    }
    this._propagated = true;
  }

  /**
   * Build the compact shadow-variable CSS text grouped by (wrappers, selector) preserving sheet order.
   */
  emitCss(transformer, opts = null) {
    this.propagate();

    const groups = new Map();
    let count = 0;

    for (const [name, list] of this.defs) {
      const mask = this.roles.get(name) || 0;
      if (!mask) continue;

      if (list.length === 1) {
        // Fast path (~95% of CSS custom properties have a single definition): zero intermediate row arrays!
        const def = list[0];
        let declStr = '';
        let lr = null;
        let rem = mask;
        while (rem) {
          const bit = rem & -rem;
          rem ^= bit;
          const outVal = transformCustomPropValue(def.raw, bit, transformer, null, opts);
          if (outVal !== null) {
            declStr += `${shadowVarName(name, bit)}:${outVal}${def.important ? '!important' : ''};`;
            count++;
          } else if (bit <= ROLE.SHADOW) {
            if (lr === null) lr = def.raw.trim().toLowerCase();
            if (lr === 'transparent' || lr === 'currentcolor') {
              declStr += `${shadowVarName(name, bit)}:${lr}${def.important ? '!important' : ''};`;
              count++;
            }
          }
        }
        if (declStr) {
          let entry = groups.get(def.gKey);
          if (!entry) {
            entry = { sheetId: def.sheetId, seq: def.seq, wrappers: def.wrappers, wKey: def.wKey, selector: def.selector, body: declStr };
            groups.set(def.gKey, entry);
          } else {
            if (def.seq < entry.seq) entry.seq = def.seq;
            entry.body += declStr;
          }
        }
        continue;
      }

      // Multi-definition custom property: evaluate real color mask across all defs so cascade resets
      // (`--bg: transparent`, `--shadow: none`) emit only for genuine color/shadow variables.
      let realMask = 0;
      const computed = new Array(list.length);
      for (let i = 0; i < list.length; i++) {
        const def = list[i];
        const row = [];
        let lr = null;
        let rem = mask;
        while (rem) {
          const bit = rem & -rem;
          rem ^= bit;
          const outVal = transformCustomPropValue(def.raw, bit, transformer, null, opts);
          if (outVal !== null) {
            realMask |= bit;
            row.push([bit, outVal, false]);
          } else if (bit <= ROLE.SHADOW) {
            if (lr === null) lr = def.raw.trim().toLowerCase();
            if (lr === 'transparent' || lr === 'currentcolor') {
              row.push([bit, lr, false]);
            } else if (lr === 'none' || lr === 'inherit' || lr === 'initial' || lr === 'unset') {
              row.push([bit, lr, true]);
            }
          }
        }
        computed[i] = row;
      }

      for (let i = 0; i < list.length; i++) {
        const def = list[i];
        const row = computed[i];
        let declStr = '';
        for (let r = 0; r < row.length; r++) {
          const item = row[r];
          if (item[2] && (realMask & item[0]) === 0) continue;
          declStr += `${shadowVarName(name, item[0])}:${item[1]}${def.important ? '!important' : ''};`;
          count++;
        }
        if (!declStr) continue;
        let entry = groups.get(def.gKey);
        if (!entry) {
          entry = { sheetId: def.sheetId, seq: def.seq, wrappers: def.wrappers, wKey: def.wKey, selector: def.selector, body: declStr };
          groups.set(def.gKey, entry);
        } else {
          if (def.seq < entry.seq) entry.seq = def.seq;
          entry.body += declStr;
        }
      }
    }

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
        // Merge strictly adjacent rules sharing identical wrapper stack (100% cascade-preserving)
        const wk = entry.wKey;
        let inner = `${entry.selector}{${entry.body}}`;
        let j = i + 1;
        while (j < ordered.length && ordered[j].wKey === wk) {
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
    this.deps.clear();
    this.defs.clear();
    this.sheetDefNames.clear();
    this.dirty = false;
    this._propagated = false;
    this.varCount = 0;
    this._seq = 0;
  }
}
