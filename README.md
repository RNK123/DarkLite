<p align="center">
  <img src="assets/logo.svg" alt="DarkLite logo" width="112" height="112">
</p>

<h1 align="center">DarkLite</h1>

<p align="center">
  <a href="https://github.com/RNK123/DarkLite/actions/workflows/ci.yml"><img src="https://github.com/RNK123/DarkLite/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/RNK123/DarkLite/releases/latest"><img src="https://img.shields.io/github/v/release/RNK123/DarkLite" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
</p>

Extension WebExtension MV3 ultra-légère de mode sombre dynamique pour **Chromium** (Chrome, Brave, Helium, Edge) et **Firefox** (Gecko 142+), sans aucune dépendance runtime.

## Points clés

- **Rapide & léger (~146 Ko)** : injection MV3 dynamique (rien n'est injecté sur les sites exclus, apps canvas ou pages déjà sombres).
- **Rendu soigné** : transformation perceptuelle OKLab/OKLCH avec contraste WCAG AA, zéro flash blanc au chargement et photos intactes.
- **Personnalisable** : 8 thèmes intégrés (*Classique*, *OLED Noir*, *Ardoise*, *Nord*, etc.), réglages en direct (luminosité, contraste, sépia, images) et CSS personnalisé.
- **Contrôle fin** : listes d'exclusion/inclusion, clic droit pour basculer un site ou un élément, planification (système ou horaire), synchronisation et import/export JSON.
- **Raccourcis** : `Alt+Shift+D` (global), `Alt+Shift+S` (site actuel).

## Installation

Téléchargez la dernière archive depuis [GitHub Releases](https://github.com/RNK123/DarkLite/releases/latest) ou compilez localement avec `node scripts/build.mjs`.

- **Chromium / Brave / Helium** : ouvrir `chrome://extensions` → activer le *Mode développeur* → *Charger l'extension non empaquetée* → sélectionner `dist/chromium/`.
- **Firefox (142+)** :
  - Temporaire : `about:debugging#/runtime/this-firefox` → *Charger un module complémentaire temporaire…* → `dist/firefox/manifest.json`.
  - Permanent : installer `dist/darklite-firefox.xpi` (Nightly / Developer Edition / LibreWolf / Floorp, ou après signature sur [AMO](https://addons.mozilla.org/developers/)).

## Développement

Nécessite Node.js ≥ 20 (et Python 3 + Pillow pour les icônes).

```bash
node scripts/build.mjs                  # Compile dist/chromium, dist/firefox, .zip et .xpi
node --test tests/unit/*.test.mjs       # Tests unitaires
node tests/e2e/benchmark.mjs            # Benchmark navigateur
```

## Licence

[MIT](LICENSE)
