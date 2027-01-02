import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { minify, mangleModuleBody, manglePrivateProps, tokenize } from '../../scripts/minify-mangle.mjs';
import { compactJs } from '../../scripts/build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('mangleModuleBody: renames profitable 3-char single-use local binding', () => {
  const code = 'function f(foo){return foo+1;}';
  const out = mangleModuleBody(code);
  assert.ok(!/\bfoo\b/.test(out), `expected foo to be mangled, got: ${out}`);
  assert.ok(out.length < code.length, `expected shorter output: ${out.length} < ${code.length}`);
});

test('mangleModuleBody: skips unprofitable shorthand binding', () => {
  const code = 'function f(){const ab=1;return {ab};}';
  const out = mangleModuleBody(code);
  // Replacing {ab} with {ab:x} costs +2 bytes while saving 1 byte at decl -> net -1 byte
  assert.equal(out, code);
});

test('mangleModuleBody: accepts preTokens without re-tokenizing', () => {
  const code = 'function f(longName){return longName*2;}';
  const tokens = tokenize(code);
  assert.equal(mangleModuleBody(code, new Set(), tokens), mangleModuleBody(code));
});

test('manglePrivateProps: preserves code unchanged on dynamic this[key] / super[key]', () => {
  const code = 'class X { _alpha() { return 1; } get(k) { return this[k] + this._alpha(); } }';
  assert.equal(manglePrivateProps(code), code);
});

test('manglePrivateProps: consistently mangles cross-mixin _private methods', () => {
  const code = [
    'const mixin = { _sharedMethod() { return this._sharedState; } };',
    'class Host { constructor() { this._sharedState = 42; } }',
    'Object.assign(Host.prototype, mixin);',
  ].join('\n');
  const out = manglePrivateProps(code);
  assert.ok(!/_sharedMethod\b/.test(out), '_sharedMethod should be mangled');
  assert.ok(!/_sharedState\b/.test(out), '_sharedState should be mangled');
  const methodMatches = out.match(/_[a-zA-Z0-9]+\(/g) || [];
  assert.equal(methodMatches.length, 1);
  // Verify the renamed state matches in both mixin and Host
  const stateRefs = [...out.matchAll(/this\.(_[a-zA-Z0-9]+)/g)].map((m) => m[1]);
  assert.equal(stateRefs.length, 2);
  assert.equal(stateRefs[0], stateRefs[1], 'cross-mixin _sharedState must map to same short name');
});

test('manglePrivateProps: never mangles string-referenced _private names', () => {
  const code = 'class Y { _keepMe() { return this._dropMe(); } _dropMe() { return "_keepMe"; } }';
  const out = manglePrivateProps(code);
  assert.ok(out.includes('"_keepMe"'), 'string literal must be preserved');
  assert.ok(out.includes('_keepMe()'), 'method matching string literal must be preserved');
  assert.ok(!/_dropMe\b/.test(out), 'unrelated _dropMe should be mangled');
});

test('minify: unified entry point runs mangle and manglePrivate safely', () => {
  const code = 'class Z { _secretMethod(longArg) { return longArg + this._secretValue; } }';
  const out = minify(code, { manglePrivate: true });
  assert.ok(!/\blongArg\b/.test(out), 'longArg should be mangled');
  assert.ok(!/_secretMethod\b/.test(out), '_secretMethod should be mangled');
  assert.ok(!/_secretValue\b/.test(out), '_secretValue should be mangled');
  new vm.Script(out);
});

test('early-curtain.js: extracted standalone module-free file parses cleanly', () => {
  const filePath = path.join(ROOT, 'src', 'extension', 'early-curtain.js');
  const src = fs.readFileSync(filePath, 'utf8');
  assert.ok(!/^\s*(?:import|export)\s/m.test(src), 'early-curtain.js must be module-free');
  assert.doesNotThrow(() => new vm.Script(src, { filename: filePath }));
});

test('compactJs: strips parens on normal lazy refs and keeps parens after new', () => {
  const lazyMap = new Map([['fn', 'Ma().x'], ['Ctor', 'Mb().y']]);
  assert.equal(compactJs('fn(1)', { lazyMap }), 'Ma().x(1)');
  assert.equal(compactJs('return fn(1)', { lazyMap }), 'return Ma().x(1)');
  assert.equal(compactJs('fn instanceof Ctor', { lazyMap }), 'Ma().x instanceof Mb().y');
  assert.equal(compactJs('new Ctor(1)', { lazyMap }), 'new(Mb().y)(1)');
});

test('compactJs: omits redundant newline between restricted keyword and closing brace', () => {
  const out = compactJs('for(let i=0;i<2;i++){continue\n}');
  assert.equal(out, 'for(let i=0;i<2;i++){continue}');
  assert.doesNotThrow(() => new vm.Script(out));
});

test('compactJs: omits redundant newline between + and string literal', () => {
  const out = compactJs("const s = 'a' +\n'b';");
  assert.equal(out, "let s='a'+'b';");
  assert.doesNotThrow(() => new vm.Script(out));
});

test('build.mjs: module IDs never use $ prefix and declarations avoid TDZ let', () => {
  const buildSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'build.mjs'), 'utf8');
  assert.ok(!/rec\.id\s*=\s*`\$/.test(buildSrc), 'rec.id must not start with $');
  assert.ok(buildSrc.includes('var _L=(f,c)=>()=>c||=f();'), '_L must be declared with var to avoid TDZ');
  assert.ok(buildSrc.includes('var ${pendingDecls.join(\',\')};'), 'module decls must use var to avoid TDZ');
  assert.ok(
    buildSrc.includes('() => `const{${binds}}=${access};`'),
    'replace() must use a function replacer so $ patterns are never interpreted',
  );
});

test('compactJs: merges consecutive let/const statements safely', () => {
  assert.equal(compactJs('const a=1;const b=2;let c=a+b;'), 'let a=1,b=2,c=a+b;');
  assert.equal(compactJs('const{a}=x;const[b]=y;'), 'let{a}=x,[b]=y;');
  assert.equal(compactJs('let a=1;{let b=2;}'), 'let a=1;{let b=2}');
  assert.equal(compactJs('for(let i=0;i<3;i++){let x=i;let y=x*2;}'), 'for(let i=0;i<3;i++){let x=i,y=x*2}');
  const out = compactJs('const fn=()=>{const a=1;const b=2;return a+b;};const r=fn();r');
  assert.equal(vm.runInNewContext(out), 3);
});
