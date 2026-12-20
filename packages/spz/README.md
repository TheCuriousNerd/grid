# Grid SPZ decoder

Grid ships a generated ES module with WebAssembly embedded as base64. The
worker and main-thread loader share this file. Normal app builds use the
checked-in bytes and need neither Emscripten nor a network fetch for SPZ.

## Provenance

- [Adobe SPZ 6694741](https://github.com/adobe/spz/tree/6694741c33d96d2883849bd3470d17f04849cdda)
  supplies the MIT-licensed C++ implementation and Emscripten bindings,
  including coordinate-system extensions. The build removes the registration
  of saveSpzToBuffer in the temporary source tree. It compiles the decoder
  with extensions enabled and link-time optimization.
- [zlib 1.3.2](https://github.com/madler/zlib/tree/v1.3.2) handles legacy gzip
  streams. [Zstandard 1.5.7](https://github.com/facebook/zstd/tree/v1.5.7)
  supplies the v4 decompressor under its BSD option.
- [Emscripten 4.0.23](https://github.com/emscripten-core/emsdk/releases/tag/4.0.23)
  generates the JavaScript and WebAssembly. The build includes runtime notices
  from the SDK. See [LICENSES.txt](LICENSES.txt) for the collected terms.

The [recipe](../../scripts/build-spz.py) pins source archives by SHA-256,
selects the translation units, applies the binding change and collects notices.
No Adobe npm wrapper or binary is used in this build. The upstream repository
contains sample scenes, which are excluded from Grid distributions.

## Reproduce

Use Python 3.9+, curl, tar and the official emsdk 4.0.23 on a POSIX host.
With the SDK installed and activated in its own directory, run from Grid:

```sh
source /path/to/emsdk/emsdk_env.sh
npm run spz:verify
node --test test/model-pipeline.test.mjs test/third-party-notices.test.mjs
```

Verification builds in a fresh directory and compares both output files
byte for byte. For offline verification after provisioning the toolchain,
pass `-- --archives /path/to/cache` with spz.tar.gz, zlib.tar.gz and
zstd.tar.gz from the recipe URLs. The hashes apply in both modes.

For an intentional update, review upstream changes, file-level credits and
the SDK runtime licences. Update the pins and run `npm run spz:verify -- --write`,
then `npm run spz:verify` and `npm run notices:update`. Review the inventory
diff. Run the model and notice suites and check web, core and desktop
artifacts. Exercise a real worker in the packaged app.

## Compatibility fixtures

The tiny [test files](../../test/fixtures/spz) were produced with the former
0.2.2 encoder and synthetic model data. To find the original input generator,
look for `makeMinimalSpzBlob` in the history of `test/model-pipeline.test.mjs`
with `git log -p -S 'spz.saveSpzToBuffer' -- test/model-pipeline.test.mjs`.
Their filenames encode version, spherical harmonic degree and point count.
The suite inserts an additional RDF coordinate record into a copy in memory.
These independent samples let us test old content without shipping an encoder.
