<p align="center">
  <img src="assets/logo.svg" alt="DarkLite logo" width="112" height="112">
</p>

<h1 align="center">DarkLite</h1>

<p align="center">
  <a href="https://github.com/RNK123/DarkLite/actions/workflows/ci.yml"><img src="https://github.com/RNK123/DarkLite/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/RNK123/DarkLite/releases/latest"><img src="https://img.shields.io/github/v/release/RNK123/DarkLite" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
</p>

**Mode sombre dynamique ultra-rapide et léger pour Firefox et Chromium** — alternative moderne à *Dark Reader* (mode Dynamique), conçue exclusivement en **extension WebExtension MV3** (`Chromium` / `Brave` / `Helium` et `Firefox`).

*Ultra-fast, lightweight dynamic dark mode alternative to Dark Reader for Chromium & Firefox (MV3 extensions), zero runtime dependencies.*

---

## Pourquoi DarkLite est beaucoup plus rapide et léger que Dark Reader ?

| Aspect | Approche classique (Dark Reader Dynamique) | DarkLite |
|---|---|---|
| **Taille du paquet** | ~1,1 Mo (config géante + UI React/Malevic) | **~146 Ko** (`.zip` / `.xpi`), **0 dépendance** (`content.js` : ~76 Ko gz, `background.js` : ~9,7 Ko gz) |
| **Injection scripts** | Injecté statiquement sur tous les sites | **MV3 dynamique** (`scripting.registerContentScripts`) : **0 octet injecté** sur les sites exclus, apps canvas ou quand l'extension est coupée + injection à chaud sans F5 |
| **Injection CSS** | Clone des feuilles entières dans des nœuds `<style>` DOM | **Feuilles constructibles `adoptedStyleSheets`** contenant **uniquement les règles delta de couleur** (**0 nœud `<style>` injecté**), 2× à 440× moins de CSS |
| **Analyse CSS** | Re-télécharge et re-parse du texte CSS complet via de lourdes chaînes de regex | **Hybride** : parcours **CSSOM direct** + scanner streaming `O(N)` à curseurs monotones + cache persistant SW (`Cache API`, TTL 7 j) |
| **Variables CSS (`--var`)** | Génère avidement 3–4 variantes pour chaque variable | **Graphe à la demande (`VarGraph`)** : n'émet que les rôles réellement consommés (`BG`, `TEXT`, `BORDER`, `BG_IMG`, `SHADOW`) + triplets **Tailwind v3 / shadcn / Tailwind v4** |
| **Espace colorimétrique** | HSL + matrice RGB (jaunes boueux, bleus parfois peu lisibles) | **OKLab / OKLCH perceptuel** avec écrêtage de gamut sRGB exact + plancher **WCAG 2.1 AA (≥ 4,5:1)** + contours automatiques des cartes élevées |
| **Shadow DOM & CSS-in-JS** | Clone un `<style>` par Web Component / resync complet | **Déduplication** (1 `CSSStyleSheet` partagée entre 200+ Shadow DOM) + hook `MAIN` (~40 lignes, compatible Xray Firefox) avec `appendSheet` incrémental |
| **Zéro flash & stabilité** | Flash blanc fréquent au chargement/F5 sur Firefox | Rideau `document_start` instantané (`early-curtain.js`), zéro pollution `localStorage`, transitions protégées (0 clignotement sur SPA/MUI) |
| **Images, Logos & Cartes** | Décodage canvas coûteux / photos parfois altérées | Photos **100 % intactes** (`0,000 / 255` diff pixel), sondes cross-origin `OffscreenCanvas` dans le service worker, cartes pastel adoucies + encre sombre, pilules sélectionnées monochromes inversées proprement |
| **Sites déjà sombres** | Peut retraiter inutilement | **Détection native en 0,4 ms** → mise en pause auto (`0 Ko` injecté), réactivation auto si le site passe en mode clair |

---

## Performances mesurées (Brave / Chromium & Firefox 160)

Médiane sur 7 exécutions réelles en navigateur headless (`tests/e2e/benchmark.mjs`) :

| Scénario | Moteur DarkLite | CSS généré | `<style>` DOM | Remarque |
|---|---:|---:|---:|---|
| **Site nativement sombre** (`already-dark.html`) | **0,40 ms** | **0 Ko** | **0** | Auto-pause instantanée (`0,000/255` diff pixel) |
| **Tailwind v3/v4 + shadcn/ui** (`@layer`, triplets, OKLCH, `display-p3`, `light-dark()`) | **2,60 ms** | **1,5 Ko** | **0** | 2,8× moins de CSS qu'un clone complet |
| **Portail d'actualités riche** (dégradés, SVG, PNG, photo, inline, `bgcolor`) | **4,40 ms** *(1,0 ms sous Firefox 160)* | **1,9 Ko** | **0** | 2,2× moins de CSS ; photo `0,000/255` diff pixel |
| **SPA 200× Shadow DOM** (200 Web Components clonés) | **7,40 ms** | **0,1 Ko** | **0** | **439,6× moins de CSS** (`0,1` vs `61,4 Ko`), 0 `<style>` vs 204 |
| **Stress 10 000 règles CSS** (952 Ko + 900 vars + 2 500 nœuds + 400 inline) | **81,30 ms** | **276,4 Ko** | **0** | **3,9× moins de CSS** (`276` vs `1 079 Ko`), -27 % de heap JS |
| **Rafale SPA `insertRule()`** (+200 règles sur feuille 10 000 règles) | **9,00 ms** | incrémental | **0** | Aucun `replaceSync` sur la feuille principale |
| **Rafale SPA 500 nœuds DOM inline** | **3,70 ms / frame** | — | **0** | Time-slicing `3,5 ms/frame` (fluide à 120 Hz) |

---

## Installation

Téléchargez les paquets prêts à l'emploi depuis [GitHub Releases](https://github.com/RNK123/DarkLite/releases/latest), ou compilez-les localement dans `dist/` en ~400 ms via `node scripts/build.mjs`.

### 1. Chromium (Chrome, Brave, Helium, Edge, Vivaldi, Opera)
1. Ouvrir `chrome://extensions` (ou `brave://extensions`).
2. Activer le **Mode développeur**.
3. Cliquer sur **Charger l'extension non empaquetée** et sélectionner le dossier `dist/chromium/`.
   *(Archive prête à déployer : `dist/darklite-chromium.zip`.)*

### 2. Firefox (Gecko 142+)
- **Chargement temporaire** :
  1. Ouvrir `about:debugging#/runtime/this-firefox`.
  2. Cliquer sur **Charger un module complémentaire temporaire…**.
  3. Sélectionner `dist/firefox/manifest.json` (ou `dist/darklite-firefox.xpi`).
- **Installation permanente** :
  - Sur Firefox Developer Edition / Nightly / ESR / LibreWolf / Floorp (`xpinstall.signatures.required = false`), installer directement `dist/darklite-firefox.xpi`.
  - Sur Firefox Release standard, signer le `.xpi` gratuitement en « non listé » sur [addons.mozilla.org](https://addons.mozilla.org/developers/) (ou via `scripts/sign-firefox.mjs`).
- **Permissions d'hôte MV3** : si Firefox laisse les permissions en optionnel, un bandeau « Autoriser » apparaît dans la popup pour activer l'assombrissement des feuilles CSS externes (CDN).

---

## Fonctionnalités & Raccourcis

- **Popup compacte sans défilement** (`336 px`, 2 onglets **Thème | Avancé** + portée **Global | Ce site**).
- **8 thèmes intégrés** : *Classique* (`#181a1b`), *OLED Noir* (`#000000`), *Ardoise* (`#0d1117`), *Nuit chaude*, *Nord*, *Minuit*, *Crépuscule*, *Contraste +* + sélecteurs de couleurs personnalisés.
- **Ajustements en direct** : Luminosité, Contraste, Sépia, Images, Niveaux de gris.
- **Menu contextuel clic droit** : activer/désactiver sur le site actuel, ou inverser/restaurer un élément ou une image précise.
- **Listes d'exclusion / d'inclusion**, exclusion auto des apps canvas (Figma, Excalidraw, Canva, Miro, Photopea, draw.io…), **synchronisation `storage.sync`** optionnelle.
- **Planification** : Manuel, Suivre le thème sombre du système (`prefers-color-scheme`), ou Plage horaire automatique (gère le passage de minuit).
- **CSS personnalisé** global (`*`) ou par domaine, cache persistant SW (`darklite-cache-v1`), **Export / Import JSON**, interface bilingue **FR / EN**.
- **Raccourcis clavier** (lus dynamiquement dans Options) :
  - `Alt + Shift + D` : Activer / désactiver globalement
  - `Alt + Shift + S` : Activer / désactiver sur le site actuel

---

## Développement, Build & Tests

Aucune dépendance `npm` requise — uniquement **Node.js** (≥ 20) et **Python 3** (avec Pillow pour les icônes et l'audit pixel).

```bash
# Générer les icônes PNG/SVG (déjà incluses)
python3 scripts/gen-icons.py

# Compiler dist/chromium, dist/firefox, .zip et .xpi
node scripts/build.mjs

# Tests unitaires (151 tests)
node --test tests/unit/*.test.mjs

# Tests E2E réels sur Brave/Chromium
node tests/e2e/cdp-test.mjs
node tests/e2e/chromium-reload-cache.mjs
node tests/e2e/chromium-v130-mv3.mjs

# Tests E2E réels sur Firefox (Gecko/Stylo + validation .xpi)
node tests/e2e/firefox-test.mjs
node tests/e2e/firefox-selected-pills.mjs
node tests/e2e/firefox-text-on-image.mjs
node tests/e2e/firefox-ui-icons.mjs
node tests/e2e/firefox-antiflash-readability.mjs
node tests/e2e/firefox-streaming-antiflash.mjs

# Audit pixel automatique
python3 tests/e2e/verify-screenshots.py

# Benchmark de performance
node tests/e2e/benchmark.mjs
```

---

## Architecture (`src/`)

```
src/
├── core/
│   ├── config.js          # Config par défaut, 8 presets, horaires, matching de domaines
│   ├── constants.js       # Masques de rôles, 148 couleurs nommées CSS4 + couleurs système, table propriétés
│   ├── color-parse.js     # Parseur CSS Color Level 4 complet + triplets nus Tailwind/shadcn
│   ├── color-math.js      # Conversions OKLab/OKLCH, gamut-clip binaire, courbes perceptuelles, WCAG AA, LRU
│   ├── css-value.js       # Réécriture dégradés, ombres (+ contour cartes), shorthands, var(), light-dark(), color-mix(), data-SVG
│   ├── css-text-parser.js # Scanner CSS streaming O(N) à curseurs monotones + préfiltre natif Irregexp
│   ├── var-graph.js       # Graphe à la demande des variables CSS + propagation de rôles + tri de cascade
│   ├── sheet-engine.js    # Compilateur CSSOM direct + texte + fusion border-color + defaults :where()
│   ├── dark-detect.js     # Détection rapide de mode sombre natif (propagation canvas CSS L3)
│   ├── inline-engine.js   # Styles inline / SVG / logos / cartes pastel / pilules monochromes réversibles & time-slicés
│   ├── site-rules.js      # Règles ciblées, apps canvas et génération des règles scripting MV3 dynamiques
│   └── engine.js          # Contrôleur principal : rideau anti-FOUC, adoptedStyleSheets, Shadow DOM partagé
└── extension/             # Manifests MV3, storage.js, page-hook.js (MAIN), content, background, popup, options, i18n, _locales
```

## Licence

[MIT](LICENSE)
