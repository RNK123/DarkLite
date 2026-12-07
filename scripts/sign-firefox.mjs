#!/usr/bin/env node
// Official Mozilla AMO API v5 unlisted self-distribution signer for DarkLite Firefox XPI.
// Zero external dependencies (Node.js built-ins only: node:crypto, fetch, FormData, Blob, node:fs, node:http).

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'src', 'extension', 'manifest.firefox.json');
const DEFAULT_INPUT = path.join(ROOT, 'dist', 'darklite-firefox.xpi');
const DEFAULT_OUTPUT = path.join(ROOT, 'dist', 'darklite-firefox-signed.xpi');
const AMO_API_BASE = 'https://addons.mozilla.org/api/v5';

const UPLOAD_POLL_MS = 2500;
const UPLOAD_TIMEOUT_MS = 180_000;
const SIGN_POLL_MS = 3000;
const SIGN_TIMEOUT_MS = 300_000;

function printHelp() {
  console.log(`Usage: AMO_JWT_ISSUER=... AMO_JWT_SECRET=... node scripts/sign-firefox.mjs [options]

Options:
  --id <gecko-id>     Remplace l'ID Gecko lu dans src/extension/manifest.firefox.json
  --input <chemin>    XPI non signé (défaut: dist/darklite-firefox.xpi)
  --output <chemin>   XPI signé de sortie (défaut: dist/darklite-firefox-signed.xpi)
  --open              Ouvre le XPI signé dans Firefox (--new-tab via serveur loopback éphémère)
  -h, --help          Affiche cette aide

Clés API Mozilla AMO (distribution non listée) :
  https://addons.mozilla.org/fr/developers/addon/api/key/`);
}

function parseArgs(argv) {
  const opts = {
    id: '',
    input: DEFAULT_INPUT,
    output: DEFAULT_OUTPUT,
    open: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--open') {
      opts.open = true;
    } else if (arg === '--id' && i + 1 < argv.length) {
      opts.id = argv[++i].trim();
    } else if (arg.startsWith('--id=')) {
      opts.id = arg.slice(5).trim();
    } else if (arg === '--input' && i + 1 < argv.length) {
      opts.input = path.resolve(argv[++i]);
    } else if (arg.startsWith('--input=')) {
      opts.input = path.resolve(arg.slice(8));
    } else if (arg === '--output' && i + 1 < argv.length) {
      opts.output = path.resolve(argv[++i]);
    } else if (arg.startsWith('--output=')) {
      opts.output = path.resolve(arg.slice(9));
    } else {
      throw new Error(`Option inconnue : ${arg} (utilisez --help)`);
    }
  }
  return opts;
}

function createAmoJwt(issuer, secret) {
  const iat = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: issuer,
    jti: crypto.randomBytes(16).toString('hex'),
    iat,
    exp: iat + 300,
  })).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const sig = crypto.createHmac('sha256', secret).update(signingInput).digest('base64url');
  return `${signingInput}.${sig}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function amoFetch(urlPath, { method = 'GET', issuer, secret, headers = {}, body } = {}) {
  const url = urlPath.startsWith('http') ? urlPath : `${AMO_API_BASE}${urlPath}`;
  const token = createAmoJwt(issuer, secret);
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `JWT ${token}`,
      ...headers,
    },
    body,
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  return { status: res.status, ok: res.ok, data, text };
}

function formatValidationMessages(validation) {
  if (!validation || !Array.isArray(validation.messages) || validation.messages.length === 0) {
    return JSON.stringify(validation || {}, null, 2);
  }
  return validation.messages
    .map((m) => {
      const loc = m.file ? ` (${m.file}${m.line ? `:${m.line}` : ''})` : '';
      return `  [${(m.type || 'info').toUpperCase()}]${loc} ${m.message || ''}${m.description ? ` — ${m.description}` : ''}`;
    })
    .join('\n');
}

function readManifestInfo() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    throw new Error(`Manifest Firefox introuvable : ${MANIFEST_PATH}`);
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const geckoId = manifest?.browser_specific_settings?.gecko?.id || '';
  const version = manifest?.version || '';
  return { geckoId, version };
}

async function uploadXpi(inputPath, issuer, secret) {
  const bytes = fs.readFileSync(inputPath);
  const form = new FormData();
  form.append('upload', new Blob([bytes], { type: 'application/x-xpinstall' }), path.basename(inputPath));
  form.append('channel', 'unlisted');

  const res = await amoFetch('/addons/upload/', {
    method: 'POST',
    issuer,
    secret,
    body: form,
  });
  if (!res.ok || !res.data?.uuid) {
    throw new Error(`Échec de l'envoi sur AMO (HTTP ${res.status}) : ${JSON.stringify(res.data || res.text)}`);
  }
  return res.data;
}

async function pollUpload(uuid, issuer, secret) {
  const deadline = Date.now() + UPLOAD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const res = await amoFetch(`/addons/upload/${encodeURIComponent(uuid)}/`, { issuer, secret });
    if (!res.ok) {
      throw new Error(`Erreur lors de la vérification de l'upload ${uuid} (HTTP ${res.status}) : ${JSON.stringify(res.data)}`);
    }
    if (res.data?.processed) {
      if (!res.data.valid) {
        const details = formatValidationMessages(res.data.validation);
        throw new Error(`La validation AMO a échoué pour l'upload ${uuid} :\n${details}`);
      }
      return res.data;
    }
    await sleep(UPLOAD_POLL_MS);
  }
  throw new Error(`Délai dépassé (${UPLOAD_TIMEOUT_MS / 1000}s) en attendant la validation AMO de l'upload ${uuid}.`);
}

async function submitVersion(geckoId, uuid, issuer, secret) {
  const encId = encodeURIComponent(geckoId);
  let res = await amoFetch(`/addons/addon/${encId}/versions/`, {
    method: 'POST',
    issuer,
    secret,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ upload: uuid }),
  });

  if (res.status === 404) {
    console.log(`Première soumission détectée pour "${geckoId}" — création de l'add-on non listé...`);
    res = await amoFetch(`/addons/addon/${encId}/`, {
      method: 'PUT',
      issuer,
      secret,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: { upload: uuid } }),
    });
  }

  if (!res.ok) {
    const detail = JSON.stringify(res.data || res.text);
    const lower = detail.toLowerCase();
    if (
      res.status === 403 ||
      (res.status === 400 && (lower.includes('already') || lower.includes('guid') || lower.includes('owner') || lower.includes('reserved')))
    ) {
      throw new Error(
        `L'identifiant Gecko "${geckoId}" semble déjà pris ou réservé par un autre compte AMO (HTTP ${res.status}).\n` +
        `Détail AMO : ${detail}\n` +
        `Choisissez un ID unique dans src/extension/manifest.firefox.json, relancez "node scripts/build.mjs", ` +
        `ou passez --id <votre-id@exemple.ext> (doit correspondre au manifest du XPI).`
      );
    }
    throw new Error(`Échec de soumission de la version pour "${geckoId}" (HTTP ${res.status}) : ${detail}`);
  }

  // POST .../versions/ returns a Version object; PUT .../addon/{id}/ returns an Addon object with `version` / `current_version`.
  const versionObj = res.data?.file ? res.data : (res.data?.version || res.data?.current_version || null);
  let versionId = versionObj?.id || null;

  if (!versionId) {
    const listRes = await amoFetch(`/addons/addon/${encId}/versions/?page_size=1`, { issuer, secret });
    if (listRes.ok && Array.isArray(listRes.data?.results) && listRes.data.results.length > 0) {
      versionId = listRes.data.results[0].id;
    }
  }
  if (!versionId) {
    throw new Error(`Impossible de déterminer l'ID de version AMO depuis la réponse : ${JSON.stringify(res.data)}`);
  }
  return { versionId, initialVersion: versionObj };
}

function extractSignedFileUrl(versionData) {
  const file = versionData?.file || (Array.isArray(versionData?.files) ? versionData.files[0] : null);
  if (!file) return { status: 'pending', url: '' };
  const status = file.status || 'pending';
  const url = file.url || '';
  return { status, url, isSigned: !!file.is_signed };
}

async function pollSignedFile(geckoId, versionId, initialVersion, issuer, secret) {
  const first = extractSignedFileUrl(initialVersion);
  if (first.url && (first.status === 'public' || first.isSigned)) {
    return first.url;
  }

  const encId = encodeURIComponent(geckoId);
  const deadline = Date.now() + SIGN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const res = await amoFetch(`/addons/addon/${encId}/versions/${encodeURIComponent(String(versionId))}/`, {
      issuer,
      secret,
    });
    if (!res.ok) {
      throw new Error(`Erreur lors du suivi de signature (HTTP ${res.status}) : ${JSON.stringify(res.data)}`);
    }
    const { status, url, isSigned } = extractSignedFileUrl(res.data);
    if (status === 'disabled') {
      throw new Error(`AMO a rejeté/désactivé la version #${versionId} : ${JSON.stringify(res.data)}`);
    }
    if (url && (status === 'public' || isSigned)) {
      return url;
    }
    await sleep(SIGN_POLL_MS);
  }
  throw new Error(`Délai dépassé (${SIGN_TIMEOUT_MS / 1000}s) en attendant la signature AMO de la version #${versionId}.`);
}

async function downloadSignedXpi(fileUrl, outputPath, issuer, secret) {
  const token = createAmoJwt(issuer, secret);
  const res = await fetch(fileUrl, {
    headers: { Authorization: `JWT ${token}` },
    redirect: 'follow',
  });
  if (!res.ok) {
    throw new Error(`Impossible de télécharger le XPI signé (HTTP ${res.status}) depuis ${fileUrl}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new Error(`Le fichier téléchargé (${buf.length} octets) ne ressemble pas à une archive XPI/ZIP valide.`);
  }
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, buf);
  return buf.length;
}

async function openSignedInFirefox(signedPath) {
  const xpiBytes = fs.readFileSync(signedPath);
  const fileName = path.basename(signedPath);

  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close(() => resolve());
    };

    const server = http.createServer((req, res) => {
      if (req.url === `/${fileName}`) {
        res.writeHead(200, {
          'Content-Type': 'application/x-xpinstall',
          'Content-Length': xpiBytes.length,
          'Cache-Control': 'no-store',
        });
        res.end(xpiBytes, () => {
          setTimeout(finish, 1500);
        });
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    const timer = setTimeout(finish, 60_000);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const url = `http://127.0.0.1:${addr.port}/${fileName}`;
      console.log(`Ouverture dans Firefox : ${url} (serveur éphémère fermé automatiquement après installation)`);
      const child = spawn('firefox', ['--new-tab', url], {
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', (err) => {
        console.error(`Impossible de lancer Firefox automatiquement (${err.message}).`);
        console.error(`Installez manuellement : ${signedPath}`);
        finish();
      });
      child.unref();
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const issuer = (process.env.AMO_JWT_ISSUER || '').trim();
  const secret = (process.env.AMO_JWT_SECRET || '').trim();
  if (!issuer || !secret) {
    console.error(
      `Variables d'environnement manquantes : AMO_JWT_ISSUER et/ou AMO_JWT_SECRET.\n` +
      `1. Générez vos identifiants API Mozilla AMO ici :\n` +
      `   https://addons.mozilla.org/fr/developers/addon/api/key/\n` +
      `2. Relancez ensuite :\n` +
      `   AMO_JWT_ISSUER="user:..." AMO_JWT_SECRET="..." node scripts/sign-firefox.mjs${opts.open ? ' --open' : ''}`
    );
    process.exit(1);
  }

  if (!fs.existsSync(opts.input)) {
    console.error(`Archive XPI introuvable : ${opts.input}\nLancez d'abord : node scripts/build.mjs`);
    process.exit(1);
  }

  const { geckoId: manifestId, version } = readManifestInfo();
  const geckoId = opts.id || manifestId;
  if (!geckoId) {
    throw new Error('Aucun ID Gecko trouvé (ni dans manifest.firefox.json ni via --id).');
  }
  if (opts.id && manifestId && opts.id !== manifestId) {
    console.warn(
      `Attention : --id="${opts.id}" diffère de "${manifestId}" dans src/extension/manifest.firefox.json.\n` +
      `AMO exige que l'ID du manifest embarqué dans le XPI corresponde exactement.`
    );
  }

  console.log(`Envoi de ${path.relative(ROOT, opts.input)} (ID: ${geckoId}, version: ${version || '?'}) vers AMO (canal unlisted)...`);
  const upload = await uploadXpi(opts.input, issuer, secret);
  console.log(`Upload créé (uuid: ${upload.uuid}) — attente de la validation AMO...`);

  await pollUpload(upload.uuid, issuer, secret);
  console.log('Validation AMO réussie — soumission de la version...');

  const { versionId, initialVersion } = await submitVersion(geckoId, upload.uuid, issuer, secret);
  console.log(`Version #${versionId} soumise — attente de la signature Mozilla...`);

  const signedUrl = await pollSignedFile(geckoId, versionId, initialVersion, issuer, secret);
  console.log('Extension signée — téléchargement du XPI signé...');

  const size = await downloadSignedXpi(signedUrl, opts.output, issuer, secret);
  console.log(`XPI signé enregistré : ${opts.output} (${(size / 1024).toFixed(1)} Ko)`);

  if (opts.open) {
    await openSignedInFirefox(opts.output);
  }
}

main().catch((err) => {
  console.error(`Erreur : ${err.message}`);
  process.exit(1);
});
