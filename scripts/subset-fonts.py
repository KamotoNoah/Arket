"""Run with Adobe's original 3.052 upright and italic variable WOFF2 files.

    pip install 'fonttools[woff]==4.69.1'
    python scripts/subset-fonts.py upright.woff2 italic.woff2

The generated files are checked in. The app build does not need fontTools.
"""
from pathlib import Path
import re
import sys

from fontTools.subset import Options, Subsetter
from fontTools.ttLib import TTFont

ui = Path(__file__).resolve().parents[1] / "web/src/ui"
css = (ui / "typography.css").read_text()


def subset(source, filename, ranges):
    font = TTFont(source, recalcTimestamp=False)
    points = set(font.getBestCmap())
    selected = set()
    for start, end in re.findall(r"U\+([\dA-F]+)(?:-([\dA-F]+))?", ranges):
        selected.update(points.intersection(range(int(start, 16), int(end or start, 16) + 1)))

    options = Options()
    options.layout_features += ["pnum", "zero"]  # Tabular digits are the default.
    options.name_IDs += [7, 8, 9, 11, 13, 14, 25]
    builder = Subsetter(options)
    builder.populate(unicodes=selected)
    builder.subset(font)

    # OFL reserved name. Retain Adobe's copyright and trademark notices.
    family = "Arket Sans Extended" if "extended" in filename else "Arket Sans"
    for record in font["name"].names:
        name = family if record.nameID in (1, 4) else family.replace(" ", "")
        original = record.toUnicode()
        renamed = re.sub(r"SourceSans3(?:VF)?", name, original)
        if renamed != original:
            record.string = renamed.encode(record.getEncoding())
    path = ui / "fonts" / filename
    font.save(path)
    return set(TTFont(path).getBestCmap())


upright, italic = sys.argv[1:]
for source, style in [(upright, ""), (italic, "-italic")]:
    covered = set()
    for suffix in ("", "-extended"):
        filename = f"arket-sans{style}{suffix}.woff2"
        face = css.split(f'"./fonts/{filename}"', 1)[1].split("}", 1)[0]
        covered.update(subset(source, filename, face.split("unicode-range:")[1].split(";")[0]))
    if covered != set(TTFont(source).getBestCmap()):
        raise ValueError(f"Missing Unicode coverage in {source}")
