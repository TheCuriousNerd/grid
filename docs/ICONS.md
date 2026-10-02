# Grid icon system

Module Hub catalog entries and GitHub `addon.json` metadata may specify an
optional `icon` such as `"grid:sparkles"`, `"grid:code"`, or `"grid:cube"`.
Browse accepts only existing `grid:<name>` tokens; missing, unknown, malformed,
URL, or markup values display the built-in `grid:puzzle` fallback. Discovery
reads this metadata without running module code. Bundled modules also declare
the same icon in their exported manifest. Artwork does not change source review
or installation permissions.

Grid uses a semantic icon layer backed by the MIT-licensed Tabler Icons
outline set. The selected visual language is a 24×24 grid, 2 px rounded
monoline stroke, `currentColor` theming, and sparse semantic color.

Core code should use Grid names instead of raw Tabler names:

```js
import { iconToken, setGridIcon } from './icons/GridIcon.js';

button.icon = iconToken('placeInSpace');
setGridIcon(buttonElement, 'placeInSpace', { size: 18 });
```

`grid:<name>` tokens are backward-compatible with the existing string icon
slots used by menus, widgets, settings, help pages, and module actions. Shared
renderers recognize those tokens and emit accessible SVG. Unknown strings are
kept as text so external modules using their own short labels continue to work.

## Finding a name

Help → **Icon Reference** (`H`, then Customize & Build) is the in-app catalog.
It is built from `IconManifest.js` at render time, so it always shows the live
set: every name with its artwork, a filter that also matches the underlying
Tabler name, click-to-copy `grid:` tokens, and the size and tone specimens.
Icon names are indexed for Help search, so searching `torus` finds the page.

## Rules

- Use the semantic names in `IconManifest.js`; do not import Tabler assets in
  feature modules.
- Decorative icons use `aria-hidden`. Icon-only controls keep their existing
  accessible label on the button.
- Use `currentColor`; state color belongs to the control or a `data-tone`, not
  to path data.
- Keep normal UI icons at 16, 20, or 24 px. The default stroke is 2 px.
- Add or remap icons in `IconManifest.js`, list the name in
  `GRID_ICON_GROUPS` so it lands in the right catalog section, then run
  `node scripts/generate-grid-icons.mjs`.
- Avoid emoji, text glyphs, handcrafted SVG paths, and per-feature icon copies.

The generated catalog records its source and license header. The dependency is
kept in `devDependencies` so the catalog can be regenerated deterministically.
The same command writes standalone SVGs to `public/icons/grid/` for static or
non-module surfaces such as the desktop browser shell. While Vite is running,
the searchable visual catalog is available at `/icons/grid/index.html`.
