#!/usr/bin/env python3
"""Regenerate the split web faces both UIs serve from `fonts-src/`.

Each licensed face in `fonts-src/` is split into woff2 files declared with
complementary `unicode-range`s in `explorer-ui/src/styles/global.css` and
`preis-ui/src/styles/global.css`:

  <Face>-latin.woff2  ASCII + Latin-1 Supplement + every symbol the apps draw
                      (dashes, quotes, ellipsis, arrows, triangles, math
                      relations, currency, and the U+2080-2089 subscript digits
                      behind the 0.0(5)7191 notation). This is what real pages
                      need, so it is the only half a page normally fetches.
  <Face>-ext.woff2    Everything else the licensed face covers - Latin
                      Extended-A/B/Additional, combining diacritics, Greek,
                      Cyrillic, CJK punctuation, fullwidth forms. Fetched only
                      when a page actually contains one of those codepoints, so
                      an accented or Cyrillic identity name still renders in the
                      brand face instead of falling back to a system font.

The explorer splits the first of these once more, because it preloads it:

  <Face>-latin.woff2    ASCII, the accented Latin-1 letters and the symbols most
                        pages draw. The letters stay together because kerning and
                        automatic hinting both work inside one file. It carries
                        only the layout features a browser applies by itself plus
                        `tnum`, the one the stylesheets ask for.
  <Face>-symbols.woff2  The rest of the `-latin` list above.

Coverage is therefore unchanged from the unsplit faces; only transfer shrinks.
The script asserts that conservation per face rather than trusting it.

Hinting is deliberately kept. Gazpacho and Geist each spend roughly half their
`glyf` bytes on TrueType bytecode, and dropping it saves a further ~9kB per face,
but it also moves the rounded advance widths: measured against the source faces,
an unhinted Gazpacho specimen drifted up to 11px over a 900px string. Page titles
are Gazpacho, and where a title wraps is exactly what the preload in
`explorer-ui/index.html` exists to stabilise, so the bytes are not worth
re-opening that layout shift. With hinting kept, the split faces render
pixel-identically to the source faces at identical advance widths.

Requires `fonttools` and `brotli` (`pip install fonttools brotli`); it is a
one-off asset step, not part of `npm run check`. Run it from anywhere with no
arguments, then copy the printed `unicode-range`s into the two stylesheets
(`explorer-ui/tests/font-coverage.test.ts` compares them with the files).
"""
import os
import sys
import glob

from fontTools.ttLib import TTFont
from fontTools import subset

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "fonts-src")
EXPLORER = os.path.join(ROOT, "explorer-ui", "public", "fonts")
PREIS = os.path.join(ROOT, "preis-ui", "public", "fonts")

# The faces the two stylesheets actually declare. GazpachoBlack and GeistBold
# are licensed but unreferenced, so they are not shipped.
FACES = [
    "GazpachoRegular", "GazpachoMedium", "GazpachoBold",
    "GeistRegular", "GeistMedium", "GeistSemiBold",
    "GeistMonoRegular", "GeistMonoMedium", "GeistMonoSemiBold",
]
# Kept in the `-latin` half. Latin-1 stays because product copy and API text use
# the middle dot, multiplication sign, plus-minus and degree signs on ordinary
# pages -- moving them out would make almost every page fetch the `-ext` half.
LATIN_RANGES = [
    (0x0000, 0x007F),  # C0 + ASCII
    (0x00A0, 0x00FF),  # Latin-1 Supplement
    (0x2013, 0x2014), (0x2018, 0x201E), (0x2020, 0x2022), (0x2026, 0x2026),
    (0x2030, 0x2030), (0x2039, 0x203A), (0x2044, 0x2044),
    (0x2070, 0x209F),  # super/subscripts, incl. U+2080-2089
    (0x20A0, 0x20BF),  # currency
    (0x2100, 0x218F),  # letterlike, number forms
    (0x2190, 0x21FF),  # arrows
    (0x2200, 0x22FF),  # math operators
    (0x2300, 0x23FF),  # misc technical (U+2304 down arrowhead)
    (0x25A0, 0x25FF),  # geometric shapes (triangles, circles, squares)
    (0x2700, 0x27BF),  # dingbats (U+2715 multiplication x)
    (0xFB00, 0xFB4F),  # fi/fl ligatures
    (0xFFFD, 0xFFFD),
]
LATIN = {c for a, b in LATIN_RANGES for c in range(a, b + 1)}
# The explorer's own `-latin` part.
CORE = {
    *range(0x0000, 0x0080), *range(0x00C0, 0x0100),
    *range(0x2080, 0x208A),  # the subscript digits of a small price
    *map(ord, "\u00a0«»·‹›–—‘’“”…←→↗↵−≈▲▼"),
}
CORE_FEATURES = "kern,liga,clig,calt,ccmp,locl,mark,mkmk,rlig,tnum"


def css_ranges(cps):
    """Compact a codepoint set into a CSS `unicode-range` value."""
    out, cps = [], sorted(cps)
    i = 0
    while i < len(cps):
        j = i
        while j + 1 < len(cps) and cps[j + 1] == cps[j] + 1:
            j += 1
        out.append(f"U+{cps[i]:04X}" if i == j else f"U+{cps[i]:04X}-{cps[j]:04X}")
        i = j + 1
    return ", ".join(out)


def parts_of(covered, out_dir):
    """The files a face is split into for one UI: name -> (codepoints, layout features)."""
    latin, ext = covered & LATIN, covered - LATIN
    if out_dir != EXPLORER:
        return {"latin": (latin, "*"), "ext": (ext, "*")}
    return {"latin": (latin & CORE, CORE_FEATURES), "symbols": (latin - CORE, "*"), "ext": (ext, "*")}


def build(face, out_dir):
    src = os.path.join(SRC, face + ".woff2")
    with TTFont(src, lazy=True) as f:
        covered = set(f.getBestCmap())
    written, regained = {}, set()
    for part, (cps, features) in parts_of(covered, out_dir).items():
        path = os.path.join(out_dir, f"{face}-{part}.woff2")
        if not cps:
            continue
        args = [
            src, "--flavor=woff2", f"--output-file={path}",
            "--unicodes=" + ",".join(f"U+{c:04X}" for c in sorted(cps)),
            # Keep the full name table so the licence and designer records survive
            # into the shipped file.
            f"--layout-features={features}", "--name-IDs=*", "--name-legacy",
            "--drop-tables+=FFTM", "--notdef-outline", "--recalc-bounds",
        ]
        subset.main(args)
        with TTFont(path, lazy=True) as f:
            regained |= set(f.getBestCmap())
        written[part] = (os.path.getsize(path), css_ranges(cps))
    assert regained == covered, (
        f"{face}: the parts no longer cover the source face "
        f"(missing {sorted(covered - regained)[:8]}, extra {sorted(regained - covered)[:8]})"
    )
    return os.path.getsize(src), written


def main():
    if not os.path.isdir(SRC):
        sys.exit(f"missing {SRC}")
    for name, out_dir in (("explorer-ui", EXPLORER), ("preis-ui", PREIS)):
        os.makedirs(out_dir, exist_ok=True)
        # Drop any previously shipped face so an unreferenced file cannot linger.
        for stale in glob.glob(os.path.join(out_dir, "*.woff2")):
            os.remove(stale)
        print(f"{name}\n{'face':22s} {'source':>7s} {'latin':>7s} {'symbols':>7s} {'ext':>7s}")
        ranges = []
        for face in FACES:
            src_size, written = build(face, out_dir)
            sizes = [written.get(part, (0, ""))[0] for part in ("latin", "symbols", "ext")]
            print(f"{face:22s} {src_size:7d} " + " ".join(f"{size:7d}" for size in sizes))
            ranges += [f"  {face}-{part}: {css}" for part, (_, css) in written.items()]
        print("unicode-range of each part:\n" + "\n".join(ranges) + "\n")


if __name__ == "__main__":
    main()
