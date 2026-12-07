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
    this.defs = new Map();          // varName -> array of { sheetId, seq, selector, wrappers, raw, important }
    this.sheetDefNames = new Map(); // sheetId -> Set<varName> for O(sheetVars) clearSheet()
    this.dirty = false;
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
  }

  addDef(sheetId, selector, wrappers, name, raw, important) {
    if (isShadowVar(name)) return;
    let list = this.defs.get(name);
    if (!list) {
      list = [];
      this.defs.set(name, list);
    }
    list.push({ sheetId, seq: this._seq++, selector, wrappers, raw, important });

    let sNames = this.sheetDefNames.get(sheetId);
    if (!sNames) {
      sNames = new Set();
      this.sheetDefNames.set(sheetId, sNames);
    }
    sNames.add(name);

    // Extract direct var(--dep) references for backward role propagation
    if (raw.indexOf('(') !== -1 && (raw.indexOf('var(') !== -1 || raw.indexOf('VAR(') !== -1 || /var\(/i.test(raw))) {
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
    }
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
  }

  /**
   * Propagate demanded role bits along `var(--a)` -> `--b` dependency edges (cycle-safe BFS).
   */
  propagate() {
    if (this.deps.size === 0) return;
    const queue = [];
    for (const [name, mask] of this.roles) {
      if (mask && this.deps.has(name)) queue.push(name);
    }
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head];
      const curMask = this.roles.get(cur) || 0;
      const defs = this.defs.get(cur);
      if (!defs) continue;

      for (let d = 0; d < defs.length; d++) {
        const raw = defs[d].raw;
        if (raw.indexOf('(') === -1) continue;
        let wrappedDeps = null;
        if (raw.indexOf('(') !== raw.lastIndexOf('(')) {
          WRAPPED_VAR_RE.lastIndex = 0;
          let fm;
          while ((fm = WRAPPED_VAR_RE.exec(raw)) !== null) {
            const fn = fm[1].toLowerCase();
            const dep = fm[2];
            if (dep === cur || isShadowVar(dep)) continue;
            if (!wrappedDeps) wrappedDeps = new Set();
            wrappedDeps.add(dep);
            let addMask = 0;
            if (fn === 'rgb' || fn === 'rgba') {
              if (curMask & (ROLE.BG | ROLE.BG_IMG)) addMask |= ROLE.RGB_BG;
              if (curMask & ROLE.TEXT) addMask |= ROLE.RGB_TEXT;
              if (curMask & (ROLE.BORDER | ROLE.SHADOW)) addMask |= ROLE.RGB_BORDER;
            } else if (fn === 'hsl' || fn === 'hsla') {
              if (curMask & (ROLE.BG | ROLE.BG_IMG)) addMask |= ROLE.HSL_BG;
              if (curMask & ROLE.TEXT) addMask |= ROLE.HSL_TEXT;
              if (curMask & (ROLE.BORDER | ROLE.SHADOW)) addMask |= ROLE.HSL_BORDER;
            } else if (fn === 'oklch') {
              if (curMask & (ROLE.BG | ROLE.BG_IMG)) addMask |= ROLE.OKLCH_BG;
              if (curMask & ROLE.TEXT) addMask |= ROLE.OKLCH_TEXT;
              if (curMask & (ROLE.BORDER | ROLE.SHADOW)) addMask |= ROLE.OKLCH_BORDER;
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
            if (wrappedDeps && wrappedDeps.has(dep)) continue;
            const prev = this.roles.get(dep) || 0;
            if ((prev & curMask) !== curMask) {
              this.roles.set(dep, prev | curMask);
              if (this.deps.has(dep)) queue.push(dep);
            }
          }
        }
      }
    }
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
        let rem = mask;
        while (rem) {
          const bit = rem & -rem;
          rem ^= bit;
          const outVal = transformCustomPropValue(def.raw, bit, transformer, null, opts);
          if (outVal !== null) {
            declStr += `${shadowVarName(name, bit)}:${outVal}${def.important ? '!important' : ''};`;
            count++;
          } else if (bit <= ROLE.SHADOW) {
            const lr = def.raw.trim().toLowerCase();
            if (lr === 'transparent' || lr === 'currentcolor') {
              declStr += `${shadowVarName(name, bit)}:${lr}${def.important ? '!important' : ''};`;
              count++;
            }
          }
        }
        if (declStr) {
          const wKey = def.wrappers.length ? def.wrappers.join('\x01') : '';
          const gKey = `${def.sheetId}\x02${wKey}\x02${def.selector}`;
          let entry = groups.get(gKey);
          if (!entry) {
            entry = { sheetId: def.sheetId, seq: def.seq, wrappers: def.wrappers, selector: def.selector, body: declStr };
            groups.set(gKey, entry);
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
        let rem = mask;
        while (rem) {
          const bit = rem & -rem;
          rem ^= bit;
          const outVal = transformCustomPropValue(def.raw, bit, transformer, null, opts);
          if (outVal !== null) {
            realMask |= bit;
            row.push([bit, outVal, false]);
          } else if (bit <= ROLE.SHADOW) {
            const lr = def.raw.trim().toLowerCase();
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
        const wKey = def.wrappers.length ? def.wrappers.join('\x01') : '';
        const gKey = `${def.sheetId}\x02${wKey}\x02${def.selector}`;
        let entry = groups.get(gKey);
        if (!entry) {
          entry = { sheetId: def.sheetId, seq: def.seq, wrappers: def.wrappers, selector: def.selector, body: declStr };
          groups.set(gKey, entry);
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
    const parts = new Array(ordered.length);
    for (let i = 0; i < ordered.length; i++) {
      const entry = ordered[i];
      let rule = `${entry.selector}{${entry.body}}`;
      for (let w = entry.wrappers.length - 1; w >= 0; w--) {
        rule = `${entry.wrappers[w]}{${rule}}`;
      }
      parts[i] = rule;
    }
    return parts.join('\n');
  }

  reset() {
    this.roles.clear();
    this.deps.clear();
    this.defs.clear();
    this.sheetDefNames.clear();
    this.dirty = false;
    this.varCount = 0;
    this._seq = 0;
  }
}
