#!/usr/bin/env node
/**
 * Zero-dependency bundler & packager for DarkLite.
 * Outputs:
 *   - dist/chromium/             (Unpacked Chromium MV3 extension)
 *   - dist/firefox/              (Unpacked Firefox MV3 extension)
 *   - dist/darklite-chromium.zip (Packaged Chromium extension archive)
 *   - dist/darklite-firefox.xpi  (Packaged Firefox add-on archive)
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { minify, mangleModuleBody, manglePrivateProps, makeShortNameGen, tokenize, splitTemplateParts, needsSpace } from './minify-mangle.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const DIST = path.join(ROOT, 'dist');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const ROLE_VALUES = {
  BG: '1', TEXT: '2', BORDER: '4', BG_IMG: '8', SHADOW: '16',
  RGB_BG: '32', RGB_TEXT: '64', RGB_BORDER: '128',
  HSL_BG: '256', HSL_TEXT: '512', HSL_BORDER: '1024',
  OKLCH_BG: '2048', OKLCH_TEXT: '4096', OKLCH_BORDER: '8192',
  RGB_SHADOW: '16384', HSL_SHADOW: '32768', OKLCH_SHADOW: '65536',
};

const NO_ASI_AFTER = new Set([
  ';', '{', ',', '(', '[', '?', ':', '=', '==', '===', '!=', '!==', '<=', '>=', '<', '>',
  '&&', '||', '??', '=>', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '&&=', '||=', '??=',
  '!', '~', '.', '?.', '...', '<<', '>>', '>>>',
]);
const NO_ASI_BEFORE = new Set(['}', ')', ']', ';', ',', ':', '?']);
const RESTRICTED_KW = new Set(['return', 'throw', 'break', 'continue', 'yield']);
const STMT_KW_AFTER_CLOSE = new Set([
  'const', 'let', 'var', 'function', 'class', 'if', 'for', 'while', 'switch', 'try',
  'return', 'else', 'catch', 'finally', 'break', 'continue', 'throw', 'do',
]);

export function compactJs(src, transformOpts = null) {
  const lazyMap = transformOpts && transformOpts.lazyMap && transformOpts.lazyMap.size > 0 ? transformOpts.lazyMap : null;
  const foldRole = !!(transformOpts && transformOpts.foldRole);
  const tokens = tokenize(src);
  let out = '';
  let lastKind = 'p';
  let lastTok = ';';
  let pendingNl = false;
  const ctrlParenStack = [];
  let lastClosedCtrlParen = false;
  // Stack of { kind: '{'|'('|'[', inLet: boolean } to safely merge consecutive `let`/`const` statements
  const frameStack = [{ kind: '{', inLet: false }];
  let pendingLetMerge = false;

  const emit = (tok, kind) => {
    if (out.length > 0) {
      if (pendingNl) {
        const keepNl =
          (RESTRICTED_KW.has(lastTok) && tok !== '}' && tok !== ';') ||
          tok === '++' || tok === '--' ||
          (lastTok === '+' && kind === 'str' ? false :
          (!NO_ASI_AFTER.has(lastTok) && !NO_ASI_BEFORE.has(tok) &&
            !(lastTok === '}' && STMT_KW_AFTER_CLOSE.has(tok))));
        if (keepNl) out += '\n';
        else if (needsSpace(lastTok, lastKind, tok, kind)) out += ' ';
      } else if (needsSpace(lastTok, lastKind, tok, kind)) {
        out += ' ';
      }
    }
    out += tok;
    lastTok = tok;
    lastKind = kind;
    pendingNl = false;
  };

  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.k === 'nl') { pendingNl = true; continue; }
    if (tk.k === 'tpl') {
      let tpl = tk.t;
      if (tpl.includes('${')) {
        const parts = splitTemplateParts(tpl);
        tpl = parts.map((p) => (p.raw !== undefined ? p.raw : '${' + compactJs(p.expr, transformOpts) + '}')).join('');
      }
      emit(tpl, 'str');
      continue;
    }
    if (tk.k === 'id') {
      if (
        foldRole && tk.t === 'ROLE' && lastTok !== '.' && lastTok !== '?.' &&
        i + 2 < tokens.length && tokens[i + 1].t === '.' && tokens[i + 2].k === 'id' &&
        Object.prototype.hasOwnProperty.call(ROLE_VALUES, tokens[i + 2].t)
      ) {
        emit(ROLE_VALUES[tokens[i + 2].t], 'num');
        i += 2;
        continue;
      }
      if (lazyMap && lazyMap.has(tk.t) && lastTok !== '.' && lastTok !== '?.') {
        let pk = i + 1;
        while (pk < tokens.length && tokens[pk].k === 'nl') pk++;
        const isObjKey = pk < tokens.length && tokens[pk].t === ':' && lastTok !== '?';
        if (!isObjKey) {
          const ref = lazyMap.get(tk.t);
          emit(lastTok === 'new' ? `(${ref})` : ref, lastTok === 'new' ? 'p' : 'id');
          continue;
        }
      }
      if ((tk.t === 'const' || tk.t === 'let') && lastTok !== '.' && lastTok !== '?.') {
        let pk = i + 1;
        while (pk < tokens.length && tokens[pk].k === 'nl') pk++;
        const nt = pk < tokens.length ? tokens[pk].t : '';
        if (nt !== ':' && nt !== '(' && nt !== '.' && nt !== '?.') {
          const top = frameStack[frameStack.length - 1];
          if (pendingLetMerge && top.kind === '{') {
            pendingLetMerge = false;
            pendingNl = false;
            top.inLet = true;
            continue;
          }
          if (
            top.kind === '{' &&
            (out.length === 0 || lastTok === ';' || lastTok === '{' || lastTok === '}' || lastTok === ':' || pendingNl)
          ) {
            top.inLet = true;
          }
          pendingLetMerge = false;
          emit('let', 'id');
          continue;
        }
      }
      if ((tk.t === 'true' || tk.t === 'false') && lastTok !== '.' && lastTok !== '?.') {
        let pk = i + 1;
        while (pk < tokens.length && tokens[pk].k === 'nl') pk++;
        const nt = pk < tokens.length ? tokens[pk].t : '';
        const isObjKey = nt === ':' && (lastTok === '{' || lastTok === ',');
        const isUnsafeNext = nt === '.' || nt === '?.' || nt === '[' || nt === '**' || nt === '(';
        if (!isObjKey && !isUnsafeNext) {
          emit('!', 'p');
          emit(tk.t === 'true' ? '0' : '1', 'num');
          continue;
        }
      }
      if (
        tk.t === 'undefined' &&
        (lastTok === '===' || lastTok === '!==' || lastTok === '==' || lastTok === '!=' ||
          lastTok === '=' || lastTok === ':' || lastTok === '?' || lastTok === 'return' ||
          lastTok === '||' || lastTok === '&&' || lastTok === '??')
      ) {
        let pk = i + 1;
        while (pk < tokens.length && tokens[pk].k === 'nl') pk++;
        const nt = pk < tokens.length ? tokens[pk].t : '';
        if (nt === ';' || nt === '}' || nt === ')' || nt === ',' || nt === '&&' || nt === '||' || nt === '??' || nt === '?' || nt === ':') {
          emit('void', 'id');
          emit('0', 'num');
          continue;
        }
      }
    }
    if (tk.t === '(') {
      ctrlParenStack.push(lastTok === 'if' || lastTok === 'while' || lastTok === 'for' || lastTok === 'with');
      lastClosedCtrlParen = false;
      frameStack.push({ kind: '(', inLet: false });
    } else if (tk.t === ')') {
      lastClosedCtrlParen = ctrlParenStack.length > 0 ? ctrlParenStack.pop() : true;
      if (frameStack.length > 1) frameStack.pop();
    } else if (tk.t === '[') {
      lastClosedCtrlParen = false;
      frameStack.push({ kind: '[', inLet: false });
    } else if (tk.t === ']') {
      lastClosedCtrlParen = false;
      if (frameStack.length > 1) frameStack.pop();
    } else if (tk.t === '{') {
      lastClosedCtrlParen = false;
      frameStack.push({ kind: '{', inLet: false });
    } else if (tk.t === '}') {
      lastClosedCtrlParen = false;
      if (frameStack.length > 1) frameStack.pop();
    } else if (
      tk.t === ';' &&
      !lastClosedCtrlParen &&
      lastTok !== 'else' && lastTok !== 'do' && lastTok !== ':' && lastTok !== ';'
    ) {
      const top = frameStack[frameStack.length - 1];
      let pk = i + 1;
      while (pk < tokens.length && tokens[pk].k === 'nl') pk++;
      const nextTk = pk < tokens.length ? tokens[pk] : null;
      if (nextTk && nextTk.t === '}') {
        top.inLet = false;
        pendingLetMerge = false;
        continue;
      }
      if (top.kind === '{' && top.inLet && nextTk && nextTk.k === 'id' && (nextTk.t === 'let' || nextTk.t === 'const')) {
        let pk2 = pk + 1;
        while (pk2 < tokens.length && tokens[pk2].k === 'nl') pk2++;
        const nt2 = pk2 < tokens.length ? tokens[pk2].t : '';
        if (nt2 !== ':' && nt2 !== '(' && nt2 !== '.' && nt2 !== '?.') {
          pendingLetMerge = true;
          top.inLet = false;
          emit(',', 'p');
          continue;
        }
      }
      top.inLet = false;
      pendingLetMerge = false;
      lastClosedCtrlParen = false;
    } else {
      lastClosedCtrlParen = false;
    }
    emit(tk.t, tk.k);
  }
  return out;
}

function compactHtml(src) {
  return src.replace(/<!--[\s\S]*?-->/g, '').replace(/>\s+</g, '><').trim();
}

function compactCss(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{}:;,>~])\s*/g, '$1')
    .replace(/;}/g, '}')
    .trim();
}

/**
 * Topologically bundle a static ES module entry into a standalone IIFE with isolated module scopes.
 */
function bundleIife(entryPath, opts = {}) {
  const absEntry = path.resolve(entryPath);
  const visited = new Map(); // absPath -> { id, code, imports, exports }
  const order = [];

  function parseModule(filePath) {
    if (visited.has(filePath)) return visited.get(filePath);
    const rec = { id: '', filePath, body: '', exports: [], lazyMap: new Map(), usedExports: new Set(), exportKeyMap: new Map() };
    visited.set(filePath, rec);

    let src = fs.readFileSync(filePath, 'utf8');
    if (opts.stripUiLabels && path.basename(filePath) === 'config.js') {
      src = src.replace(/(mkPreset\('[^']+',\s*)'[^']*'\s*,\s*'[^']*'/g, "$1'',''");
    }
    const dir = path.dirname(filePath);
    const importRe = /^import\s+(\/\*@lazy\*\/\s+)?\{([\s\S]*?)\}\s+from\s+['"]([^'"]+)['"]\s*;?/gm;

    const deps = [];
    src = src.replace(importRe, (_m, lazyMark, spec, rel) => {
      const target = path.resolve(dir, rel);
      const depRec = parseModule(target);
      const items = spec.split(',').map((s) => s.trim()).filter(Boolean).map((item) => {
        const parts = item.split(/\s+as\s+/);
        const expName = parts[0].trim();
        const localName = (parts[1] || parts[0]).trim();
        depRec.usedExports.add(expName);
        return { expName, localName };
      });
      if (lazyMark) {
        for (const it of items) {
          rec.lazyMap.set(it.localName, { depRec, expName: it.expName });
        }
        return '';
      }
      deps.push({ depRec, items });
      return `__IMPORT_PLACEHOLDER_${deps.length - 1}__`;
    });

    const exports = []; // { expName, localName }
    src = src.replace(/^export\s+(?:async\s+)?function\s+([a-zA-Z0-9_$]+)/gm, (m, name) => {
      exports.push({ expName: name, localName: name });
      return m.replace(/^export\s+/, '');
    });
    src = src.replace(/^export\s+class\s+([a-zA-Z0-9_$]+)/gm, (m, name) => {
      exports.push({ expName: name, localName: name });
      return m.replace(/^export\s+/, '');
    });
    src = src.replace(/^export\s+(const|let|var)\s+([a-zA-Z0-9_$]+)/gm, (m, kw, name) => {
      exports.push({ expName: name, localName: name });
      return `${kw} ${name}`;
    });
    src = src.replace(/^export\s+\{([\s\S]*?)\}\s*;?/gm, (_m, spec) => {
      for (const item of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
        const parts = item.split(/\s+as\s+/);
        exports.push(parts.length === 2
          ? { expName: parts[1].trim(), localName: parts[0].trim() }
          : { expName: parts[0].trim(), localName: parts[0].trim() });
      }
      return '';
    });

    rec.deps = deps;
    rec.body = src;
    rec.exports = exports;
    rec.id = `M${base62(order.length)}`;
    order.push(rec);
    return rec;
  }

  function base62(n) {
    const chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
    if (n < 62) return chars[n];
    let s = '';
    do { s = chars[n % 62] + s; n = Math.floor(n / 62); } while (n > 0);
    return s;
  }

  const entryRec = parseModule(absEntry);

  // Mark eagerly reachable modules (via static non-/*@lazy*/ imports from entry).
  // Eager modules execute immediately without lazy thunk wrapper overhead, while
  // /*@lazy*/-only modules keep memoized thunks so V8 PreParser skips them on cold start.
  const eagerStack = [entryRec];
  entryRec.eager = true;
  while (eagerStack.length > 0) {
    const cur = eagerStack.pop();
    for (let d = 0; d < cur.deps.length; d++) {
      const dep = cur.deps[d].depRec;
      if (!dep.eager) {
        dep.eager = true;
        eagerStack.push(dep);
      }
    }
  }

  // Assign short export keys ONLY for exports actually referenced by another module in this bundle
  for (let i = 0; i < order.length; i++) {
    const rec = order[i];
    const nextKey = makeShortNameGen(new Set());
    for (const exp of rec.exports) {
      if (rec.usedExports.has(exp.expName)) {
        rec.exportKeyMap.set(exp.expName, nextKey());
      }
    }
  }

  const protectedModuleNames = new Set(['_L']);
  for (let i = 0; i < order.length; i++) protectedModuleNames.add(order[i].id);

  const chunks = [];
  for (let i = 0; i < order.length; i++) {
    const rec = order[i];
    let body = rec.body;
    for (let d = 0; d < rec.deps.length; d++) {
      const { depRec, items } = rec.deps[d];
      const binds = items.map((it) => `${depRec.exportKeyMap.get(it.expName)}:${it.localName}`).join(',');
      const access = depRec.eager ? depRec.id : `${depRec.id}()`;
      body = body.replace(`__IMPORT_PLACEHOLDER_${d}__`, () => `const{${binds}}=${access};`);
    }
    const resolvedLazy = new Map();
    for (const [localName, info] of rec.lazyMap) {
      const access = info.depRec.eager ? info.depRec.id : `${info.depRec.id}()`;
      resolvedLazy.set(localName, `${access}.${info.depRec.exportKeyMap.get(info.expName)}`);
    }
    const isConstantsFile = path.basename(rec.filePath) === 'constants.js';
    const compact = opts.compact !== false
      ? compactJs(body, { lazyMap: resolvedLazy, foldRole: !isConstantsFile })
      : body.trim();
    if (i === order.length - 1 && rec.exports.length === 0) {
      const finalBody = opts.compact !== false ? mangleModuleBody(compact, protectedModuleNames) : compact;
      chunks.push({ kind: 'entry', text: finalBody });
    } else {
      const activeExports = rec.exports
        .filter((e) => rec.usedExports.has(e.expName))
        .map((e) => `${rec.exportKeyMap.get(e.expName)}:${e.localName}`);
      const withReturn = `${compact}${compact.endsWith('}') || compact.endsWith(';') ? '' : '\n'}return{${activeExports.join(',')}};`;
      const finalBody = opts.compact !== false ? mangleModuleBody(withReturn, protectedModuleNames) : withReturn;
      if (rec.eager) {
        chunks.push({ kind: 'decl', text: `${rec.id}=(()=>{${finalBody}})()` });
      } else {
        // Lazy memoized module thunk: uncalled modules stay in V8 PreParser (zero bytecode, zero heap alloc!)
        chunks.push({ kind: 'decl', text: `${rec.id}=_L(()=>{${finalBody}})`, lazy: true });
      }
    }
  }

  const hasLazy = chunks.some((c) => c.lazy);
  const parts = [];
  if (hasLazy) parts.push('var _L=(f,c)=>()=>c||=f();');
  let pendingDecls = [];
  const flushDecls = () => {
    if (pendingDecls.length > 0) {
      parts.push(`var ${pendingDecls.join(',')};`);
      pendingDecls = [];
    }
  };
  for (const ch of chunks) {
    if (ch.kind === 'decl') pendingDecls.push(ch.text);
    else {
      flushDecls();
      parts.push(ch.text);
    }
  }
  flushDecls();

  const banner = opts.banner ? opts.banner + '\n' : '';
  const bundled = `${banner}(()=>{'use strict';${parts.join('')}})();\n`;
  return opts.compact !== false ? manglePrivateProps(bundled) + '\n' : bundled;
}

function copyDir(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function createZip(srcDir, outZip) {
  const py = `
import os, sys, zipfile
src, dst = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for root, dirs, files in os.walk(src):
        dirs.sort()
        for f in sorted(files):
            full = os.path.join(root, f)
            rel = os.path.relpath(full, src)
            zf.write(full, rel)
`;
  execFileSync('python3', ['-c', py, srcDir, outZip], { stdio: 'inherit' });
}

function fmtSize(buf) {
  const raw = Buffer.byteLength(buf);
  const gz = zlib.gzipSync(buf, { level: 9 }).length;
  return `${(raw / 1024).toFixed(1)} KB (${(gz / 1024).toFixed(1)} KB gz)`;
}

function checkSyntax(filePath) {
  const code = fs.readFileSync(filePath, 'utf8');
  new vm.Script(code, { filename: filePath });
}

function buildEarlyCurtainSnippet() {
  return fs.readFileSync(path.join(SRC, 'extension', 'early-curtain.js'), 'utf8');
}

function build() {
  const t0 = performance.now();

  // Ensure icons exist
  const iconDir = path.join(SRC, 'extension', 'icons');
  if (!fs.existsSync(path.join(iconDir, 'icon-128.png'))) {
    execFileSync('python3', [path.join(ROOT, 'scripts', 'gen-icons.py')], { stdio: 'inherit' });
  }

  fs.rmSync(DIST, { recursive: true, force: true });
  const chrDir = path.join(DIST, 'chromium');
  const ffDir = path.join(DIST, 'firefox');
  fs.mkdirSync(chrDir, { recursive: true });
  fs.mkdirSync(ffDir, { recursive: true });

  // Build shared JS bundles
  const earlyCurtainBundle = minify(compactJs(buildEarlyCurtainSnippet())) + '\n';
  const contentBundle = bundleIife(path.join(SRC, 'extension', 'content.js'), { stripUiLabels: true });
  const bgBundle = bundleIife(path.join(SRC, 'extension', 'background.js'), { stripUiLabels: true });
  const popupBundle = bundleIife(path.join(SRC, 'extension', 'popup.js'));
  const optionsBundle = bundleIife(path.join(SRC, 'extension', 'options.js'), { stripUiLabels: true });
  const auditOverlayBundle = bundleIife(path.join(SRC, 'extension', 'audit-overlay.js'), { stripUiLabels: true });
  const bugCaptureBundle = bundleIife(path.join(SRC, 'extension', 'bug-capture.js'), { stripUiLabels: true });
  const pageHookBundle = minify(compactJs(fs.readFileSync(path.join(SRC, 'extension', 'page-hook.js'), 'utf8'))) + '\n';

  const popupCss = compactCss(fs.readFileSync(path.join(SRC, 'extension', 'popup.css'), 'utf8'));
  const optionsCss = compactCss(fs.readFileSync(path.join(SRC, 'extension', 'options.css'), 'utf8'));
  const popupHtml = compactHtml(fs.readFileSync(path.join(SRC, 'extension', 'popup.html'), 'utf8'));
  const optionsHtml = compactHtml(fs.readFileSync(path.join(SRC, 'extension', 'options.html'), 'utf8'));

  for (const [targetDir, manifestName] of [
    [chrDir, 'manifest.chromium.json'],
    [ffDir, 'manifest.firefox.json'],
  ]) {
    fs.copyFileSync(path.join(SRC, 'extension', manifestName), path.join(targetDir, 'manifest.json'));
    fs.writeFileSync(path.join(targetDir, 'page-hook.js'), pageHookBundle);
    fs.writeFileSync(path.join(targetDir, 'early-curtain.js'), earlyCurtainBundle);
    fs.writeFileSync(path.join(targetDir, 'content.js'), contentBundle);
    fs.writeFileSync(path.join(targetDir, 'background.js'), bgBundle);
    fs.writeFileSync(path.join(targetDir, 'popup.js'), popupBundle);
    fs.writeFileSync(path.join(targetDir, 'options.js'), optionsBundle);
    fs.writeFileSync(path.join(targetDir, 'audit-overlay.js'), auditOverlayBundle);
    fs.writeFileSync(path.join(targetDir, 'bug-capture.js'), bugCaptureBundle);
    fs.writeFileSync(path.join(targetDir, 'popup.css'), popupCss);
    fs.writeFileSync(path.join(targetDir, 'options.css'), optionsCss);
    fs.writeFileSync(path.join(targetDir, 'popup.html'), popupHtml);
    fs.writeFileSync(path.join(targetDir, 'options.html'), optionsHtml);
    copyDir(path.join(SRC, 'extension', '_locales'), path.join(targetDir, '_locales'));
    copyDir(iconDir, path.join(targetDir, 'icons'));
  }

  // Verify JS syntax of every generated bundle for both Chromium and Firefox
  const bundleFiles = [
    'page-hook.js', 'early-curtain.js', 'content.js', 'background.js',
    'popup.js', 'options.js', 'audit-overlay.js', 'bug-capture.js',
  ];
  for (const dir of [chrDir, ffDir]) {
    for (const name of bundleFiles) checkSyntax(path.join(dir, name));
  }

  // Validate both manifests parse as JSON and match package.json version
  for (const mfPath of [path.join(chrDir, 'manifest.json'), path.join(ffDir, 'manifest.json')]) {
    const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
    if (mf.version !== PKG.version) {
      throw new Error(`Manifest version mismatch in ${mfPath}: ${mf.version} !== ${PKG.version}`);
    }
  }

  // Package .zip (Chromium) & .xpi (Firefox)
  const chrZip = path.join(DIST, 'darklite-chromium.zip');
  const ffXpi = path.join(DIST, 'darklite-firefox.xpi');
  createZip(chrDir, chrZip);
  createZip(ffDir, ffXpi);

  const ms = (performance.now() - t0).toFixed(0);
  console.log(`\nDarkLite v${PKG.version} built in ${ms} ms (0 runtime dependencies)\n`);
  console.log(`  page-hook.js        : ${fmtSize(pageHookBundle)}`);
  console.log(`  early-curtain.js    : ${fmtSize(earlyCurtainBundle)}`);
  console.log(`  content.js          : ${fmtSize(contentBundle)}`);
  console.log(`  background.js       : ${fmtSize(bgBundle)}`);
  console.log(`  popup.js            : ${fmtSize(popupBundle)}`);
  console.log(`  options.js          : ${fmtSize(optionsBundle)}`);
  console.log(`  audit-overlay.js    : ${fmtSize(auditOverlayBundle)}`);
  console.log(`  bug-capture.js      : ${fmtSize(bugCaptureBundle)}`);
  console.log(`  darklite-chromium.zip : ${(fs.statSync(chrZip).size / 1024).toFixed(1)} KB`);
  console.log(`  darklite-firefox.xpi  : ${(fs.statSync(ffXpi).size / 1024).toFixed(1)} KB\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  build();
}
