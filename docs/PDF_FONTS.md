# Liberation Sans in PDF previews

Grid keeps the four original Liberation Sans 1.07.4 fonts and the legacy
PDF.js renderer and worker. The hosted and desktop builds include the
editable source for the fonts. No font installation or network connection
to a third party is required.

## Getting the source

Press **H**, open **Third-party notices**, search for **Liberation Sans**,
expand **Liberation Sans 1.07.4 font source** and select **Download font source**.
The button checks the archive against the reviewed SHA-256 before saving.
If a separately updated core encounters an older host, check which font
version the host actually serves.

| Distribution | Location |
|---|---|
| Repository | [Original source archive](../third-party/liberation-fonts-1.07.4.tgz) |
| Hosted site | `pdfjs/standard_fonts/liberation-fonts-1.07.4.tgz` relative to the app, alongside the TTF files and `LICENSE_LIBERATION` |
| Packaged desktop | Same relative URL via the local app server. The files are inside `app.asar` under `dist/pdfjs/standard_fonts/` |
| Saved single HTML file or separate core image | These contain the notices. The external TTF files and source archive stay with the host. A local `file:` copy cannot fetch the host's PDF assets. |

## Why these files stay together

[Mozilla's provenance record](https://github.com/mozilla/pdf.js/blob/4315a4be3168373e6c674fbf6723a20c50994f80/external/standard_fonts/README.md)
identifies the unmodified 1.07.4 release. The four fonts and the
[full terms](https://github.com/mozilla/pdf.js/blob/4315a4be3168373e6c674fbf6723a20c50994f80/external/standard_fonts/LICENSE_LIBERATION)
match that revision byte for byte in both the locked `pdfjs-dist@6.4.299`
and the inspected `6.5.438` package. Their SHA-256 values are pinned in
[the PDF asset checks](../scripts/pdf-assets.mjs). The newer OFL-licensed
Liberation family has different terms. PDF.js indexes XFA widths and
scaling factors by glyph ID. A substitute needs matching tables and a fresh
review of the resulting assets.

These files carry the GNU GPL version 2 with the Liberation terms. Treat the
TTFs as separately distributed font software. The exception for embedding
a font in a document does not by itself address separate TTF downloads.
Grid supplies the complete editable source with the files under the
[GPLv2 §3 source delivery approach](https://spdx.org/licenses/GPL-2.0-only.html).
Preserve the original notices, terms and recipients' rights. The licence's
trademark rules apply to redistributing modified fonts.

The [original tarball mirrored by Debian](https://deb.debian.org/debian/pool/main/f/fonts-liberation/fonts-liberation_1.07.4.orig.tar.gz)
matches the size and SHA-256 in the [Debian source record](https://deb.debian.org/debian/pool/main/f/fonts-liberation/fonts-liberation_1.07.4-11.dsc).
It contains the SFD design files, Makefile, FontForge scripts, authorship
records, `License.txt` and `COPYING`. The full upstream archive is unchanged.
We use the equivalent `.tgz` suffix because Vite interprets `.gz` as HTTP
content encoding and browsers then decompress the file before verification.
The review compared checksums and did not authenticate the Debian signature.

## Reproducing the comparison

Run from the repository root with the locked JavaScript dependencies,
GNU Make, FontForge and Python with fontTools. Only the comparison needs
the font tools. A regular Grid build copies the original binaries.

```sh
npm run notices:check
archive=third-party/liberation-fonts-1.07.4.tgz
echo "ad98b7498dc2992f7f0868f79b65ce4a720a3acdb63ab3f1f1cb6881117a5406  $archive" | shasum -a 256 -c -
work=$(mktemp -d)
tar -xzf "$archive" -C "$work"
make -C "$work/liberation-fonts-1.07.4" ttf-dir
python3 scripts/check-pdf-fonts.py "$work/liberation-fonts-1.07.4/liberation-fonts-ttf-1.07.4"
```

On 2026-12-16, FontForge 20251009 and fontTools 4.69.1 matched every
shipped glyph by name, decomposed outline and horizontal metrics, including
the advance and left side bearing. Each style matched 681 glyphs and all
668 character mappings. The modern export adds one alternate each in regular
and bold, six each in italic and bold italic, and changes 17 glyph IDs per
style. This comparison supports the source match. It does not establish
byte reproducibility or identical hinting and layout tables. Keep the rebuilt
fonts out of the distribution.

## Distribution checks

- Run `npm run test:notices` and the [artifact checks](../THIRD-PARTY-NOTICES.md#pdf-release-checks).
  A notice refresh cannot silently accept a changed source, font or licence.
  Verify each target's complete PDF asset tree. Test the actual download
  from Help and the relative URL using the same access as the fonts. Check
  for host filters, HTML rewrites or automatic decompression of the tarball.
- Compare before and after with an unembedded four-style Helvetica page and
  an XFA form missing a font such as Myriad Pro. In a separate PDF.js test,
  set `useSystemFonts: false` and enable XFA for the form. Confirm four
  successful TTF requests, matching text, geometry and pixels on each engine.
  Grid's normal PDF settings stay unchanged. Also exercise the editor, a
  placed viewer, saved HTML, malformed input and the desktop plugin fallback.
- Before shipping, review whether the actual collection qualifies as an
  aggregate under GPLv2 §2. Review store terms and further restrictions
  under §§6–7 independently. Grid permission 3 cannot waive third-party
  conditions. For a physical product, check the right to access and change
  the source and reinstall modified fonts on that product under Liberation
  §1(b). A source archive alone does not resolve those questions.
- Check prior binaries and any repackaged distributions separately. A
  current build cannot establish what accompanied an earlier copy.

## Font compatibility test results

These results describe the font source change tested with Grid Zero 0.0.39.
Adding the source archive left all 200 existing files under `pdfjs/`
unchanged. The PDF.js renderer and worker also matched byte for byte.
A clean offline npm install reproduced the web build.

| Check | Observed result |
|---|---|
| Source delivery | SHA-256 matched through Vite development and preview servers, a hosted subdirectory and the packaged Mac app. Help rejected an HTML response substituted for the archive. |
| PDF.js worker | The four-style page and a missing-font XFA sample each fetched all four TTFs. Before and after images, text and layout matched within each engine on Chrome 159, Pixel 7 emulation and WebKit 27.2 with iPhone 13 emulation. XFA was enabled in the test harness only. |
| Grid previews | The editor displayed text and a two-page illustrated PDF and handled malformed input. The same samples worked in saved HTML offline. The Media Screen component produced distinct page textures. |
| Unsigned Mac app | Electron 43.8.3 on Apple silicon passed file drop, original PDF download, Inventory copy, desktop and placed viewer, reopen and the browser plugin fallback with PDF.js blocked. |
| Desktop archive inspection | macOS ARM64, Linux ARM64 and Windows x64 and ia32 unpacked app archives passed the complete asset and notice checks. |

Mobile coverage used emulation. Windows and Linux coverage was limited to
cross-packaging and inspection. Installers, physical devices and store
delivery were outside this verification.
