// Lightweight Firefox MV3 WebExtension API shim for headless Firefox 160 E2E suites.
// Serves the EXACT built extension bundles (`dist/firefox/page-hook.js`, `early-curtain.js`, `content.js`)
// and bridges `browser.storage.local`, `browser.runtime.sendMessage` (`FETCH_CSS`), and `browser.runtime.onMessage`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FF_DIST = path.resolve(__dirname, '../../dist/firefox');

export const FIREFOX_BIN = process.env.FIREFOX_BIN || (fs.existsSync('/usr/bin/firefox') ? '/usr/bin/firefox' : 'firefox');

export function loadFirefoxExtBundles() {
  return {
    pageHook: fs.readFileSync(path.join(FF_DIST, 'page-hook.js'), 'utf8'),
    earlyCurtain: fs.readFileSync(path.join(FF_DIST, 'early-curtain.js'), 'utf8'),
    content: fs.readFileSync(path.join(FF_DIST, 'content.js'), 'utf8'),
  };
}

export function serveFirefoxExtBundle(urlPath, res, bundles) {
  if (urlPath === '/page-hook.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(bundles.pageHook);
    return true;
  }
  if (urlPath === '/early-curtain.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(bundles.earlyCurtain);
    return true;
  }
  if (urlPath === '/content.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(bundles.content);
    return true;
  }
  return false;
}

export function buildFirefoxExtHeadHtml({ initialConfig = null, fetchProxyPath = '/__ext_fetch', preScript = '' } = {}) {
  const initJson = initialConfig ? JSON.stringify(initialConfig) : 'null';
  const shim = `<script>
(function() {
  var store = {};
  var initCfg = ${initJson};
  if (initCfg) {
    store.darklite_config = initCfg;
    try { sessionStorage.setItem('__dl_cfg_v1__', JSON.stringify(initCfg)); } catch (e) {}
  }
  try {
    var savedNd = localStorage.getItem('__dl_test_nd_v2__');
    if (savedNd) store.darklite_nd_v2 = JSON.parse(savedNd);
  } catch (e) {}
  var changeListeners = [];
  var msgListeners = [];
  var api = {
    storage: {
      local: {
        get: function(keys, cb) {
          var out = {};
          if (Array.isArray(keys)) {
            for (var i = 0; i < keys.length; i++) if (keys[i] in store) out[keys[i]] = store[keys[i]];
          } else if (typeof keys === 'string') {
            if (keys in store) out[keys] = store[keys];
          } else {
            Object.assign(out, store);
          }
          if (cb) { cb(out); return; }
          return Promise.resolve(out);
        },
        set: function(obj, cb) {
          var changes = {};
          var ks = Object.keys(obj || {});
          for (var i = 0; i < ks.length; i++) {
            var k = ks[i];
            changes[k] = { oldValue: store[k], newValue: obj[k] };
            store[k] = obj[k];
            if (k === 'darklite_nd_v2') {
              try { localStorage.setItem('__dl_test_nd_v2__', JSON.stringify(obj[k])); } catch (e) {}
            }
          }
          for (var j = 0; j < changeListeners.length; j++) {
            try { changeListeners[j](changes, 'local'); } catch (e) {}
          }
          if (cb) { cb(); return; }
          return Promise.resolve();
        },
      },
      onChanged: {
        addListener: function(fn) { changeListeners.push(fn); },
      },
    },
    runtime: {
      lastError: null,
      sendMessage: function(msg, cb) {
        if (msg && msg.type === 'FETCH_CSS' && msg.url) {
          var p = fetch(${JSON.stringify(fetchProxyPath)} + '?url=' + encodeURIComponent(msg.url))
            .then(function(r) {
              if (!r.ok) return null;
              return r.text().then(function(css) { return { css: css }; });
            })
            .catch(function() { return null; });
          if (cb) { p.then(cb); return; }
          return p;
        }
        if (cb) { cb(null); return; }
        return Promise.resolve(null);
      },
      onMessage: {
        addListener: function(fn) { msgListeners.push(fn); },
      },
    },
  };
  window.browser = api;
  window.chrome = api;
  window.__darklite = {
    getState: function() {
      var res = null;
      for (var i = 0; i < msgListeners.length; i++) {
        try { msgListeners[i]({ type: 'GET_STATE' }, {}, function(r) { if (r) res = r; }); } catch (e) {}
      }
      return res;
    },
    disable: function() {
      var next = Object.assign({}, store.darklite_config || {}, { enabled: false });
      api.storage.local.set({ darklite_config: next });
    },
    setConfig: function(patch) {
      var next = Object.assign({}, store.darklite_config || {}, patch);
      api.storage.local.set({ darklite_config: next });
    },
  };
})();
</script>`;
  return `${shim}${preScript}<script src="/page-hook.js"></script><script src="/early-curtain.js"></script><script src="/content.js"></script>`;
}
