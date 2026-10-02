# Flatland model depth regression

The regression is reproducible with authored geometry using the installed
`@pixiv/three-vrm` MToonMaterial; no external model asset is needed or redistributed.
At the standard 250-unit overhead camera distance (near 0.1, far 25000), an
opaque outer surface 0.01 units ahead of an internal surface becomes red instead
of green when 200 entities divide the depth interval. The previous
`atan(eyeDepth * 0.01)` mapping compresses both surfaces into the same depth-buffer
value. This is an opaque-material failure, independent of transparency.

The corrected mapping centers/scales depth around each entity's camera-space
bounds. It remains bounded and monotonic outside those cached bounds, including
skinned/morphed motion. The fragment shader maps interpolated original depth,
since nonlinear vertex-only mapping can invert sloped triangle occlusion.
Disjoint depth bands and world +Z / stable-ID ranking are retained. Authored
mesh render queues now retain their relative order within each entity's interval.
No persisted transforms or ordinary spatial materials change.

## Repeat the GPU checks

Supply an external Playwright installation (no production dependency added),
then run from the repository root:

```sh
GRID_QA_PLAYWRIGHT_MODULE=/absolute/path/to/playwright \
GRID_QA_CHROMIUM=/absolute/path/to/chromium \
node scripts/qa-flatland-depth.mjs
```

Both variables are optional if Playwright and its matching Chromium are already
available. The harness serves only its own fixture on an ephemeral loopback
port and reads the immutable `da631077` baseline depth manager from Git.
Screenshots and numeric results are saved under `output/playwright/`.

The MacBook GPU run produced these center-pixel RGB results:

| Case | RGB |
| --- | --- |
| Ordinary rendering | 0, 250, 0 |
| Baseline Flatland (internal mesh leaks) | 250, 0, 0 |
| Corrected Flatland | 0, 250, 0 |
| Northern image behind whole model | 0, 250, 0 |
| Southern image ahead of whole model | 0, 0, 255 |
| Southern half-alpha image | 0, 125, 127 |
| Southern cutout hole | 0, 250, 0 |
| Skinned / animated MToon | 0, 125, 0 |
| Restored spatial materials | 0, 125, 0 |
| Sloped outer triangle ahead of internal mesh | 0, 128, 0 |

Three presentation teardown/recreation cycles dispose six MToon clones and
restore original material identities. In a separate disposable browser context,
forced `?standalone=1` Grid also passed two actual `core.scene` reloads with
nonempty material caches: each old manager's cache and records cleared, a new
manager was created, canvas count stayed stable, and spatial switching worked.
Production profiles/worlds and the existing source checkout were not modified.

Automated checks: 16 Flatland tests, 95 rendering tests, 104 module tests, and
`npm run build`. The fixture exercises representative multipart/skinned MToon
geometry, alpha images, and cutouts; it does not certify every third-party VRM
or Safari. The finite depth buffer still limits extremely crowded scenes or
nearly coincident surfaces. Fragment depth writes may reduce early-depth GPU
optimizations; no performance benchmark is claimed.
