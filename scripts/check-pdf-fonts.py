# Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
"""Compare reviewed PDF.js glyphs with a local FontForge rebuild. See docs/PDF_FONTS.md."""

import argparse
from pathlib import Path

from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.ttLib import TTFont


def outline(glyphs, name):
    pen = DecomposingRecordingPen(glyphs)
    glyphs[name].draw(pen)
    return pen.value


def compare(shipped, rebuilt):
    with TTFont(shipped) as original, TTFont(rebuilt) as candidate:
        for font in (original, candidate):
            if font["name"].getDebugName(5) != "Version 1.07.4":
                raise ValueError(f"Unexpected version for {shipped.name}")
        cmap = original.getBestCmap()
        if not cmap.items() <= candidate.getBestCmap().items():
            raise ValueError(f"Changed character mapping in {shipped.name}")
        old, new = original.getGlyphSet(), candidate.getGlyphSet()
        if len(old) != 681 or len(cmap) != 668:
            raise ValueError(f"Unreviewed glyph set in {shipped.name}")
        # A modern compiler may emit extra alternates and different IDs.
        # Compare named glyphs, decomposing references to their actual outlines.
        for name in old:
            if original["hmtx"][name] != candidate["hmtx"][name] or outline(old, name) != outline(new, name):
                raise ValueError(f"Changed metrics or outline in {shipped.name} for {name}")
        moved = sum(original.getGlyphID(name) != candidate.getGlyphID(name) for name in old)
        print(f"{shipped.name} matched {len(cmap)} mappings and {len(old)} glyphs. "
              f"Extra glyph count {len(new) - len(old)}. Changed ID count {moved}.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rebuilt", type=Path, help="Directory containing the regenerated TTFs")
    directory = parser.parse_args().rebuilt
    upstream = Path(__file__).resolve().parents[1] / "node_modules/pdfjs-dist/standard_fonts"
    for style in ("Regular", "Bold", "Italic", "BoldItalic"):
        filename = f"LiberationSans-{style}.ttf"
        compare(upstream / filename, directory / filename)
