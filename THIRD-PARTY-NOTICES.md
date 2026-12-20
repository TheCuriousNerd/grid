# Third-party software in Grid Zero

Press **H** and select **Third-party notices** under **About**. Search by
package name, author or text, then expand a result to read and copy it.
This works offline, including in the saved single-file browser build.
See the [licensing guide](licensing/README.md) for Grid Zero’s own code and artwork.

## Where notices travel

| Output | Included material |
|---|---|
| Hosted web and desktop renderer | `dist/THIRD-PARTY-NOTICES.txt`, the Help page, decoder notices, Tabler licence, PDF.js asset terms and Liberation Sans source |
| Saved `dist/grid.html` | Notice text inside the application, available through Help without fetching a sibling file |
| Core image | Help content and `THIRD-PARTY-NOTICES.txt` included before hashing and optional signing |
| Desktop | Renderer contents inside app.asar plus Electron and Chromium notices in the desktop distribution |

This is a conservative cross-platform collection. Inclusion in the list does
not imply that a package runs in every format. Keep upstream licence files in
place. Do not strip Electron or Chromium notices from a repackaged application.

The Flatland drawing tools use `clipper-lib`. Its npm archive links to the
Boost and JSBN terms in `clipper.js` but omits the licence files. Review both
notices in `third-party/clipper-lib.txt` against the source headers on upgrades.

## Reproduce and check

With the supported Node version and a normal locked `npm ci` install including
optional packages, run the following from the checkout root. Notice generation
during builds is offline.

```sh
npm run notices:check
npm run test:notices
npm run build:web
npm run build:core-image
npm run notices:verify -- --web dist-core-image/*.gridcore
```

For local macOS packaging use `npm run build:mac:unsigned` and then
`npm run notices:verify -- "dist-electron/mac-arm64/Grid Zero.app/Contents/Resources/app.asar"`
with the actual architecture directory. Run the web check first because
each new Vite build replaces dist. Pass any other unpacked app.asar to the
same verifier to inspect it without launching the app.

## How to review a dependency update

1. Check changed versions, source archives, licences, attribution and any
   embedded code. Resolve unknown rights with the upstream author. Review
   actual distribution targets, including transitive native libraries.
2. Inspect the runtime lock entries and their root LICENSE, LICENCE, NOTICE,
   COPYING and copyright files. The collector also covers Electron, generated
   Tabler icons, the four PDF.js asset families and checked-in decoder files.
   Account explicitly for new generated assets, workers, optional native
   packages and copied material that the renderer module graph cannot see.
3. Update any curated files, then run `npm run notices:update` and inspect
   `third-party/inventory.json` in the diff. Commit the reviewed changes
   together. This command records hashes and cannot grant permission.
   The checked inventory tracks versions, lock integrity, licence declarations,
   package notice hashes, decoder bytes and the complete rendered text.
4. Run the checks above on a clean install. CI checks PRs, builds both browser
   formats and verifies the core-image payload. Test packaged desktop targets
   separately. Verify the download, user-facing notices and any corresponding
   source links remain available over the supported release lifetime.

## Reviewing security overrides

The editor includes DOMPurify through Monaco. Check the resolved version in
the renderer inventory even though npm lists it as a development dependency.
The updater and packager pin an older semver range. Keep the override limited
to that range so consumers of earlier majors receive their own patch releases.

Electron Builder uses ASAR for packaging, Universal for merging Mac builds,
tar for archives and minimatch for file selection. Review ASAR and Universal
together when changing the overrides. Keep the minimatch override limited to
the affected major. Older tools use different APIs. Test a clean npm 9 install
as well as the current npm version and verify the resulting archives.

Run `npm audit` and `npm audit --omit=dev` separately. Check `npm explain glob`
when updating the Squirrel.Windows peer. Its legacy temporary directory helper
uses rimraf with the callback-based glob API. Grid builds NSIS and portable
Windows packages. Recheck the dependency path before adding Squirrel targets.

## Sources and attribution

- The five [model decoder files](public/decoders/README.txt) match Three.js 0.160.1,
  [Basis Universal 1.15_final](https://github.com/BinomialLLC/basis_universal/tree/962d4ac4222a27e61a9e76c8ee4bf819bedbd749/webgl/transcoder/build)
  and [Draco 1.5.6 glTF](https://github.com/google/draco/tree/9f856abaafb4b39f1f013763ff061522e0261c6f/javascript).
  Retain the [Apache license](public/decoders/LICENSE.txt), the
  [Draco authors](public/decoders/draco/AUTHORS.txt) and the supplemental
  [Basis notice](public/decoders/basis/NOTICE.txt).
- The Basis transcoder supports Zstandard in KTX2 textures. Its
  [matching source](https://github.com/BinomialLLC/basis_universal/blob/962d4ac4222a27e61a9e76c8ee4bf819bedbd749/zstd/zstddeclib.c)
  includes Zstandard 1.4.9 and xxHash. Distribute the
  [BSD license](public/decoders/basis/Zstandard-LICENSE.txt) and
  [source credits](public/decoders/basis/Zstandard-and-xxHash-credits.txt)
  with these files. The [SPZ notices](packages/spz/LICENSES.txt) cover a separate
  Zstandard build. Check both sets of terms when updating either decoder.
- [Tabler](public/icons/grid/LICENSE.txt) is checked against the pinned package.
  PDF.js retains its library licence and the notices for the copied fonts,
  character maps, colour profiles and image decoders.
- Grid supplies its own private [deferred-value adapter](packages/lazy-val/index.cjs)
  for Electron tooling. The local package name satisfies the consumers' CommonJS
  imports. Its version follows their compatibility range. It is first-party
  code. Keep `install-links=true` so npm packs the folder for desktop builds.
  Run `npm ci` after changing the adapter. The notice check rejects registry
  and nested copies and the ASAR verifier compares the packaged files.
- Grid builds its [SPZ decoder](packages/spz/README.md) from pinned
  Niantic and Adobe sources. Its [notices](packages/spz/LICENSES.txt) include
  the MIT source headers, zlib, Zstandard and Emscripten runtime terms.
  The inventory hashes the recipe, decoder and notices. Run `npm run spz:verify`
  with the pinned SDK to reproduce the checked-in files.
- Grid selects the BSD option for node-forge.
- PDF.js is a build input. Vite bundles the legacy renderer and worker and
  copies the four asset families. Electron uses Chromium canvas. The optional
  Node backend, `@napi-rs/canvas`, may be installed on a developer machine but
  must stay out of distributed builds. The archive check rejects both the
  redundant Node package and native canvas, and compares the copied assets
  with the installed PDF.js package. Keep PDF.js in the notice collector's
  explicit list of bundled development dependencies.
- Monaco Editor ships with its MIT licence and ThirdPartyNotices.txt. Grid Editor
  loads its editor and language workers locally. Code IDE is a separate add-on
  and its external runtimes are excluded from Grid Zero.

### PDF release checks

For **Liberation Sans 1.07.4**, press **H**, open **Third-party notices**,
search for `Liberation Sans`, expand the font source entry and select
**Download font source**. Hosted and desktop builds include the complete
[original archive](third-party/liberation-fonts-1.07.4.tgz) next to
the fonts. Keep the entire `pdfjs/` directory together. Verify the download
from the actual distribution route against the SHA-256 in the notice.
See [font provenance, rebuild and distribution checks](docs/PDF_FONTS.md).

Run the desktop archive verifier against each target build. Use a clean guest
profile and drag a multipage PDF containing text and a raster image directly
over the Monaco editing surface. Verify the page count, image, scrolling and
downloaded bytes. Copy to Inventory, open the standard viewer, resize it, place
it in the world, retract and reopen. With the PDF.js module blocked in a fresh
session, verify that the standard desktop viewer displays the document in the
plugin. The plugin fallback makes a typed copy only for files of known size
up to 64 MiB. Grid Editor reports an unavailable preview and allows download.

The historical native inventory in `third-party/native-canvas.txt` and its
refresh script document the previous build. If a future server feature needs
Node canvas, review the binaries, their target-specific SBOMs, source links
and notices before including them in a distribution.
