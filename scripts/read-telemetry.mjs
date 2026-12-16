#!/usr/bin/env node
/**
 * Zero-dependency CLI telemetry reader for DarkLite across Firefox, Brave, and Helium.
 * Strictly read-only: copies Firefox SQLite (+WAL) to a temp dir before reading,
 * and parses Chromium LevelDB (.ldb + .log) directly from disk without locking.
 *
 * Usage:
 *   node scripts/read-telemetry.mjs [--browser=all|firefox|brave|helium] [--json] [--raw]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TELEMETRY_STORE_KEY, hydrateTelemetry, buildTelemetryReport } from '../src/core/telemetry.js';

const HOME = os.homedir();
const FIREFOX_ADDON_ID = 'darklite@darklite.ext';
const FALLBACK_CHROMIUM_IDS = ['apdehnapacnccjdilmpnfhkgenmafkjp'];
const MATCH_PATH_SUBSTR = 'darklite';

// --- Snappy decompressor (used by both Chromium LevelDB .ldb and Firefox IDB) ---
function readVarint(buf, pos) {
  let val = 0;
  let shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    val |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { val: val >>> 0, pos };
    shift += 7;
  }
  throw new Error('Truncated varint');
}

function uncompressSnappy(buf) {
  const { val: targetLen, pos: start } = readVarint(buf, 0);
  const out = Buffer.allocUnsafe(targetLen);
  let pos = start;
  let o = 0;
  while (pos < buf.length) {
    const tag = buf[pos++];
    const type = tag & 0x03;
    if (type === 0) {
      let len = (tag >>> 2) + 1;
      if (len > 60) {
        const extra = len - 60;
        len = 0;
        for (let i = 0; i < extra; i++) len |= buf[pos++] << (8 * i);
        len += 1;
      }
      buf.copy(out, o, pos, pos + len);
      pos += len;
      o += len;
    } else {
      let len = 0;
      let offset = 0;
      if (type === 1) {
        len = ((tag >>> 2) & 0x07) + 4;
        offset = ((tag & 0xe0) << 3) | buf[pos++];
      } else if (type === 2) {
        len = (tag >>> 2) + 1;
        offset = buf[pos] | (buf[pos + 1] << 8);
        pos += 2;
      } else {
        len = (tag >>> 2) + 1;
        offset = (buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16) | (buf[pos + 3] << 24)) >>> 0;
        pos += 4;
      }
      let src = o - offset;
      for (let i = 0; i < len; i++) out[o++] = out[src++];
    }
  }
  return out.subarray(0, o);
}

// --- SpiderMonkey StructuredClone decoder (Firefox IndexedDB storage.local) ---
function decodeStructuredClone(buf) {
  let pos = 0;
  const readPair = () => {
    if (pos + 8 > buf.length) throw new Error('Unexpected EOF in StructuredClone');
    const lo = buf.readUInt32LE(pos);
    const hi = buf.readUInt32LE(pos + 4);
    pos += 8;
    return { lo, hi };
  };
  const readDoubleAt = (p) => buf.readDoubleLE(p);
  const readString = (lo) => {
    const isLatin1 = (lo & 0x80000000) !== 0;
    const len = lo & 0x7fffffff;
    const byteLen = isLatin1 ? len : len * 2;
    const slice = buf.subarray(pos, pos + byteLen);
    pos += (byteLen + 7) & ~7;
    return isLatin1 ? slice.toString('latin1') : slice.toString('utf16le');
  };

  // Optional SCTAG_HEADER (0xFFF10000)
  if (buf.length >= 8 && buf.readUInt32LE(4) === 0xfff10000) {
    pos += 8;
  }

  const allObjects = [];
  const stack = [];
  const readValue = () => {
    const startPos = pos;
    const { lo, hi } = readPair();
    if (hi < 0xfff00000) return readDoubleAt(startPos);
    switch (hi) {
      case 0xffff0000: return null;
      case 0xffff0001: return undefined;
      case 0xffff0002: return Boolean(lo);
      case 0xffff0003: return lo | 0;
      case 0xffff0004: return readString(lo);
      case 0xffff0005: { // Date
        const d = buf.readDoubleLE(pos);
        pos += 8;
        return new Date(d).toISOString();
      }
      case 0xffff0007: { // Array
        const arr = [];
        allObjects.push(arr);
        stack.push({ type: 'arr', target: arr });
        return arr;
      }
      case 0xffff0008: { // Object
        const obj = {};
        allObjects.push(obj);
        stack.push({ type: 'obj', target: obj });
        return obj;
      }
      case 0xffff0009: // Back-reference object
        return allObjects[lo] ?? null;
      default:
        return undefined;
    }
  };

  const root = readValue();
  while (stack.length > 0 && pos + 8 <= buf.length) {
    const top = stack[stack.length - 1];
    const peekHi = buf.readUInt32LE(pos + 4);
    if (peekHi === 0xffff0013) { // SCTAG_END_OF_KEYS
      pos += 8;
      stack.pop();
      continue;
    }
    const key = readValue();
    const val = readValue();
    if (top.type === 'arr' && typeof key === 'number') {
      top.target[key] = val;
    } else if (key !== undefined) {
      top.target[String(key)] = val;
    }
  }
  return root;
}

function encodeFirefoxIdbStringKey(str) {
  const out = Buffer.alloc(str.length + 1);
  out[0] = 0x30;
  for (let i = 0; i < str.length; i++) out[i + 1] = str.charCodeAt(i) + 1;
  return out;
}

// --- Read Firefox extension storage.local (read-only temp copy) ---
function findFirefoxProfiles() {
  const roots = [
    path.join(HOME, '.config', 'mozilla', 'firefox'),
    path.join(HOME, '.mozilla', 'firefox'),
  ];
  const found = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const iniPath = path.join(root, 'profiles.ini');
    const activePaths = new Set();
    if (fs.existsSync(iniPath)) {
      const ini = fs.readFileSync(iniPath, 'utf8');
      for (const m of ini.matchAll(/^Default=(.+)$/gm)) {
        const rel = m[1].trim();
        if (rel && rel !== '1' && rel !== '0') {
          activePaths.add(path.isAbsolute(rel) ? rel : path.join(root, rel));
        }
      }
      // Also include all [Profile*] Path= entries (respecting IsRelative=0/1) so non-default profiles are never missed
      for (const section of ini.split(/\r?\n(?=\[)/)) {
        const pathMatch = /^Path=(.+)$/m.exec(section);
        if (!pathMatch) continue;
        const pVal = pathMatch[1].trim();
        if (!pVal) continue;
        const relMatch = /^IsRelative=(\d)$/m.exec(section);
        const isRel = relMatch ? relMatch[1] !== '0' : !path.isAbsolute(pVal);
        activePaths.add(isRel ? path.join(root, pVal) : pVal);
      }
    }
    if (activePaths.size === 0) {
      for (const d of fs.readdirSync(root)) {
        if (/backup|crashrecovery/i.test(d)) continue;
        const full = path.join(root, d);
        if (fs.existsSync(path.join(full, 'prefs.js'))) activePaths.add(full);
      }
    }
    for (const p of activePaths) {
      if (fs.existsSync(path.join(p, 'prefs.js'))) found.push(p);
    }
  }
  return found;
}

function readFirefoxTelemetry(key) {
  const results = [];
  for (const profDir of findFirefoxProfiles()) {
    const prefsTxt = fs.readFileSync(path.join(profDir, 'prefs.js'), 'utf8');
    const m = prefsTxt.match(/user_pref\("extensions\.webextensions\.uuids",\s*"(.+?)"\);/);
    if (!m) continue;
    const uuids = JSON.parse(m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
    const uuid = uuids[FIREFOX_ADDON_ID];
    if (!uuid) continue;

    const storageBase = path.join(profDir, 'storage', 'default');
    if (!fs.existsSync(storageBase)) continue;
    const prefix = `moz-extension+++${uuid}`;
    const extDirs = fs.readdirSync(storageBase).filter((d) => d.startsWith(prefix));
    for (const ed of extDirs) {
      const idbDir = path.join(storageBase, ed, 'idb');
      if (!fs.existsSync(idbDir)) continue;
      const sqliteFiles = fs.readdirSync(idbDir).filter((f) => f.endsWith('.sqlite'));
      for (const sf of sqliteFiles) {
        const src = path.join(idbDir, sf);
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-ff-tel-'));
        try {
          for (const suf of ['', '-wal', '-shm']) {
            if (fs.existsSync(src + suf)) fs.copyFileSync(src + suf, path.join(tmpDir, 'db.sqlite' + suf));
          }
          const db = new DatabaseSync(path.join(tmpDir, 'db.sqlite'), { readOnly: false });
          try {
            const keyBuf = encodeFirefoxIdbStringKey(key);
            const row = db.prepare('SELECT data FROM object_data WHERE key = ?').get(keyBuf);
            if (row && row.data) {
              const rawBlob = Buffer.from(row.data);
              let decoded;
              try {
                decoded = decodeStructuredClone(uncompressSnappy(rawBlob));
              } catch {
                decoded = decodeStructuredClone(rawBlob);
              }
              results.push({
                browser: 'firefox',
                profile: path.basename(profDir),
                extId: FIREFOX_ADDON_ID,
                raw: decoded,
              });
            }
          } finally {
            db.close();
          }
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    }
  }
  return results;
}

// --- Read Chromium LevelDB (.ldb SSTable + .log WAL) strictly read-only ---
function parseLevelDbLog(buf, entries) {
  const BLOCK_SIZE = 32768;
  let blockStart = 0;
  let frag = [];
  const consumeRecord = (rec) => {
    if (rec.length < 12) return;
    let seq = Number(rec.readBigUInt64LE(0));
    const count = rec.readUInt32LE(8);
    let p = 12;
    for (let i = 0; i < count && p < rec.length; i++) {
      const type = rec[p++];
      const kLen = readVarint(rec, p);
      p = kLen.pos;
      const key = rec.subarray(p, p + kLen.val).toString('utf8');
      p += kLen.val;
      let val = null;
      if (type === 1) {
        const vLen = readVarint(rec, p);
        p = vLen.pos;
        val = rec.subarray(p, p + vLen.val).toString('utf8');
        p += vLen.val;
      }
      const prev = entries.get(key);
      if (!prev || seq >= prev.seq) entries.set(key, { seq, deleted: type === 0, val });
      seq += 1;
    }
  };

  while (blockStart < buf.length) {
    const blockEnd = Math.min(blockStart + BLOCK_SIZE, buf.length);
    let pos = blockStart;
    while (pos + 7 <= blockEnd) {
      const len = buf.readUInt16LE(pos + 4);
      const type = buf[pos + 6];
      if (type === 0 && len === 0) break;
      const dataStart = pos + 7;
      const dataEnd = dataStart + len;
      if (dataEnd > blockEnd) break;
      const chunk = buf.subarray(dataStart, dataEnd);
      pos = dataEnd;
      if (type === 1) { // FULL
        frag = [];
        try { consumeRecord(chunk); } catch {}
      } else if (type === 2) { // FIRST
        frag = [chunk];
      } else if (type === 3) { // MIDDLE
        frag.push(chunk);
      } else if (type === 4) { // LAST
        frag.push(chunk);
        try { consumeRecord(Buffer.concat(frag)); } catch {}
        frag = [];
      }
    }
    blockStart += BLOCK_SIZE;
  }
}

function parseLevelDbTable(buf, entries) {
  if (buf.length < 48) return;
  const magicLo = buf.readUInt32LE(buf.length - 8);
  const magicHi = buf.readUInt32LE(buf.length - 4);
  if (magicLo !== 0xdb477524 || magicHi !== 0x8b80fb57) return;

  const readBlock = (offset, size) => {
    const compType = buf[offset + size];
    const slice = buf.subarray(offset, offset + size);
    return compType === 1 ? uncompressSnappy(slice) : slice;
  };
  const iterBlock = (block, cb) => {
    if (block.length < 4) return;
    const numRestarts = block.readUInt32LE(block.length - 4);
    const limit = block.length - 4 - numRestarts * 4;
    let p = 0;
    let prevKey = Buffer.alloc(0);
    while (p < limit) {
      const shared = readVarint(block, p); p = shared.pos;
      const nonShared = readVarint(block, p); p = nonShared.pos;
      const valLen = readVarint(block, p); p = valLen.pos;
      const key = Buffer.concat([prevKey.subarray(0, shared.val), block.subarray(p, p + nonShared.val)]);
      p += nonShared.val;
      const val = block.subarray(p, p + valLen.val);
      p += valLen.val;
      prevKey = key;
      cb(key, val);
    }
  };

  let fp = buf.length - 48;
  // Skip metaindex handle, read index handle
  const miOff = readVarint(buf, fp); fp = miOff.pos;
  const miSz = readVarint(buf, fp); fp = miSz.pos;
  const ixOff = readVarint(buf, fp); fp = ixOff.pos;
  const ixSz = readVarint(buf, fp);
  const indexBlock = readBlock(ixOff.val, ixSz.val);
  iterBlock(indexBlock, (_k, handle) => {
    const hOff = readVarint(handle, 0);
    const hSz = readVarint(handle, hOff.pos);
    const dataBlock = readBlock(hOff.val, hSz.val);
    iterBlock(dataBlock, (ikey, valBuf) => {
      if (ikey.length < 8) return;
      const userKey = ikey.subarray(0, ikey.length - 8).toString('utf8');
      const tag = ikey.readBigUInt64LE(ikey.length - 8);
      const type = Number(tag & 0xffn);
      const seq = Number(tag >> 8n);
      const prev = entries.get(userKey);
      if (!prev || seq >= prev.seq) {
        entries.set(userKey, { seq, deleted: type === 0, val: type === 1 ? valBuf.toString('utf8') : null });
      }
    });
  });
}

function readLevelDbKey(dir, key) {
  if (!fs.existsSync(dir)) return null;
  const entries = new Map();
  const files = fs.readdirSync(dir).sort();
  for (const f of files) {
    if (f.endsWith('.ldb') || f.endsWith('.sst')) {
      try { parseLevelDbTable(fs.readFileSync(path.join(dir, f)), entries); } catch {}
    }
  }
  for (const f of files) {
    if (f.endsWith('.log')) {
      try { parseLevelDbLog(fs.readFileSync(path.join(dir, f)), entries); } catch {}
    }
  }
  const hit = entries.get(key);
  if (!hit || hit.deleted || !hit.val) return null;
  return JSON.parse(hit.val);
}

function discoverChromiumExtIds(profileDir) {
  const ids = new Set(FALLBACK_CHROMIUM_IDS);
  for (const prefName of ['Preferences', 'Secure Preferences']) {
    const p = path.join(profileDir, prefName);
    if (!fs.existsSync(p)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      const settings = data?.extensions?.settings || {};
      for (const [eid, info] of Object.entries(settings)) {
        const hay = `${info?.manifest?.name || ''} ${info?.path || ''}`.toLowerCase();
        if (hay.includes(MATCH_PATH_SUBSTR)) ids.add(eid);
      }
    } catch {}
  }
  return [...ids];
}

function readChromiumTelemetry(browserName, userDataDir, key) {
  if (!fs.existsSync(userDataDir)) return [];
  const profiles = fs.readdirSync(userDataDir).filter((d) => d === 'Default' || d.startsWith('Profile '));
  const results = [];
  for (const prof of profiles) {
    const profDir = path.join(userDataDir, prof);
    for (const eid of discoverChromiumExtIds(profDir)) {
      const extDir = path.join(profDir, 'Local Extension Settings', eid);
      if (!fs.existsSync(extDir)) continue;
      const raw = readLevelDbKey(extDir, key);
      if (raw) {
        results.push({ browser: browserName, profile: prof, extId: eid, raw });
      }
    }
  }
  return results;
}

function parseSince(val) {
  if (!val) return 0;
  const rel = /^(\d+(?:\.\d+)?)([mhdw])$/i.exec(val.trim());
  if (rel) {
    const num = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : unit === 'd' ? 86_400_000 : 604_800_000;
    return Date.now() - Math.round(num * mult);
  }
  const parsed = Date.parse(val);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseArgs(argv) {
  const opts = { browser: 'all', json: false, raw: false, top: 10, version: '', since: 0 };
  for (const arg of argv) {
    if (arg === '--json') opts.json = true;
    else if (arg === '--raw') opts.raw = true;
    else if (arg.startsWith('--browser=')) opts.browser = arg.split('=')[1].toLowerCase();
    else if (arg.startsWith('--top=')) opts.top = Math.max(1, parseInt(arg.split('=')[1], 10) || 10);
    else if (arg.startsWith('--version=')) opts.version = arg.split('=')[1].trim();
    else if (arg.startsWith('--since=')) opts.since = parseSince(arg.split('=')[1]);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const items = [];

  if (opts.browser === 'all' || opts.browser === 'firefox') {
    items.push(...readFirefoxTelemetry(TELEMETRY_STORE_KEY));
  }
  if (opts.browser === 'all' || opts.browser === 'brave') {
    items.push(...readChromiumTelemetry('brave', path.join(HOME, '.config', 'BraveSoftware', 'Brave-Browser'), TELEMETRY_STORE_KEY));
  }
  if (opts.browser === 'all' || opts.browser === 'helium') {
    items.push(...readChromiumTelemetry('helium', path.join(HOME, '.config', 'net.imput.helium'), TELEMETRY_STORE_KEY));
  }

  const reportOpts = { topN: opts.top, version: opts.version, since: opts.since };
  const reports = items.map((it) => ({
    browser: it.browser,
    profile: it.profile,
    extId: it.extId,
    report: buildTelemetryReport(hydrateTelemetry(it.raw), reportOpts),
    ...(opts.raw ? { raw: it.raw } : {}),
  }));

  if (opts.json) {
    console.log(JSON.stringify(reports, null, 2));
    return;
  }

  if (reports.length === 0) {
    console.log(`No DarkLite telemetry (${TELEMETRY_STORE_KEY}) found for browser=${opts.browser}.`);
    return;
  }

  for (const entry of reports) {
    const s = entry.report.summary || {};
    const errs = entry.report.recentErrors || [];
    const sites = (entry.report.slowestSites || []).slice(0, opts.top);
    const verSuffix = entry.report.lastVersion ? ` v${entry.report.lastVersion}` : '';
    const filterTag = s.filtered ? ' [filtered]' : '';
    console.log(`\n=== DarkLite Telemetry [${entry.browser} / ${entry.profile}] (${entry.extId}${verSuffix})${filterTag} ===`);
    const filterStr = s.filter > 0 ? ` | Filter: ${s.filter}` : '';
    const postUpdStr = s.postLoadUpdates > 0 ? ` | PostLoadUpd: ${s.postLoadUpdates}` : '';
    console.log(
      `  Visits: ${s.visits ?? 0} (${s.uniqueSites ?? 0} sites) | Active: ${s.active ?? 0} | NativeDark: ${s.nativeDark ?? 0} | Disabled: ${s.disabled ?? 0}${filterStr}`
    );
    const activeInitStr = s.activeAvgInitMs > 0
      ? `Active init: avg=${s.activeAvgInitMs}ms p50=${s.p50InitMs}ms p95=${s.p95InitMs}ms max=${s.activeMaxInitMs}ms`
      : `Init: avg=${s.avgInitMs ?? 0}ms max=${s.maxInitMs ?? 0}ms`;
    const remoteStr = s.avgRemoteMs > 0 ? ` | AvgRemote: ${s.avgRemoteMs}ms` : '';
    console.log(`  ${activeInitStr} | MaxUpdate: ${s.maxUpdateMs ?? 0}ms${postUpdStr}${remoteStr}`);
    console.log(
      `  Cache hit: ${s.cacheHitPct ?? 0}% | Anomalies: ${s.anomalies ?? 0} | Errors: ${s.errors ?? 0} | RemoteFailed: ${s.remoteFailed ?? 0} | CurtainTimeouts: ${s.curtainTimeouts ?? 0} | UserDisabled: ${s.userDisabled ?? 0} | UserFilter: ${s.userFilter ?? 0}`
    );
    if ((s.rulesScanned || 0) > 0 || (s.shadowRoots || 0) > 0 || (s.iconsInverted || 0) > 0 || (s.sheetsCrossOrigin || 0) > 0) {
      console.log(
        `  Engine: rules=${s.rulesRewritten ?? 0}/${s.rulesScanned ?? 0} (skip=${s.rulesSkipped ?? 0}) | vars=${s.varsMapped ?? 0} | xorigin=${s.sheetsCrossOrigin ?? 0} | shadow=${s.shadowRoots ?? 0} (reused=${s.shadowSheetsReused ?? 0}) | icons=${s.iconsInverted ?? 0}`
      );
    }
    if (errs.length > 0) {
      console.log(`  Recent errors (${errs.length}):`);
      for (const e of errs.slice(0, 10)) {
        const when = e.ts ? new Date(e.ts).toISOString() : '';
        const vTag = e.v ? ` v${e.v}` : '';
        console.log(`    - [${when}${vTag}] ${e.host || '?'} (${e.phase || 'engine'}): ${e.msg}`);
      }
    } else {
      console.log('  Recent errors: 0');
    }
    if (sites.length > 0) {
      console.log(`  Top ${sites.length} impact/problem sites:`);
      for (const site of sites) {
        const initAvg = site.activeAvgInitMs > 0 ? site.activeAvgInitMs : site.avgInitMs;
        const kb = (site.avgDeltaBytes / 1024).toFixed(0);
        const tags = (site.lastAnomalies && site.lastAnomalies.length) ? ` [${site.lastAnomalies.join(',')}]` : '';
        const vTag = site.lastVersion ? ` v${site.lastVersion}` : '';
        const upStr = site.maxUpdateMs > 0 ? ` upd=${site.maxUpdateMs}ms` : '';
        console.log(
          `    - ${site.host}${vTag}: ${site.visits}x (${site.anomalies} anom) init=${initAvg}/${site.maxInitMs}ms sheets=${site.avgSheetsMs}ms inl=${site.avgInlineMs}ms delta=${kb}KB${upStr}${tags}`
        );
      }
    }
  }
}

main();
