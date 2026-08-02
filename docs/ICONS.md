# Grid icon system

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

## Rules

- Use the semantic names in `IconManifest.js`; do not import Tabler assets in
  feature modules.
- Decorative icons use `aria-hidden`. Icon-only controls keep their existing
  accessible label on the button.
- Use `currentColor`; state color belongs to the control or a `data-tone`, not
  to path data.
- Keep normal UI icons at 16, 20, or 24 px. The default stroke is 2 px.
- Add or remap icons in `IconManifest.js`, then run
  `node scripts/generate-grid-icons.mjs`.
- Avoid emoji, text glyphs, handcrafted SVG paths, and per-feature icon copies.

The generated catalog records its source and license header. The dependency is
kept in `devDependencies` so the catalog can be regenerated deterministically.
The same command writes standalone SVGs to `public/icons/grid/` for static or
non-module surfaces such as the desktop browser shell. While Vite is running,
the searchable visual catalog is available at `/icons/grid/index.html`.
