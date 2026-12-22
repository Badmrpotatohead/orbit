"""Build demo icon fonts. Requires fonttools[woff] (FontTools + Brotli).

Keep named icon glyphs used anywhere in dashboard/demo source, plus ASCII
ligature inputs. Disable automatic GSUB closure so ASCII does not retain every
icon; retained icon glyphs still keep their ligature rules and variable axes.
"""
from pathlib import Path
import re
from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

root = Path(__file__).resolve().parent.parent
out = root / 'demo/runtime/fonts'
out.mkdir(parents=True, exist_ok=True)
paths = [root / 'src/dashboard.html', * (root / 'src/modules').rglob('*.js'),
         * (root / 'demo/runtime').rglob('*.js')]
names = set()
for path in paths:
    names.update(re.findall(r'\b[a-z][a-z0-9_]{1,70}\b', path.read_text(encoding='utf-8')))
css = (root / 'vendor/fonts/fonts.css').read_text(encoding='utf-8')
css = re.sub(r'url\(\./(?!material-symbols)([^)]+)\)', r'url(/vendor/fonts/\1)', css)
for family in ('outlined', 'rounded'):
    source = next((root / 'vendor/fonts').glob(f'material-symbols-{family}-*.woff2'))
    font = TTFont(source)
    glyphs = [g for g in font.getGlyphOrder() if g.split('.')[0] in names]
    options = subset.Options()
    options.flavor = 'woff2'
    options.layout_closure = False
    options.layout_features = ['*']
    cutter = subset.Subsetter(options=options)
    cutter.populate(glyphs=glyphs, unicodes=range(32, 127))
    cutter.subset(font)
    # Dashboard icons use the default optical size/grade. Retain weight and
    # fill axes (active/filled states), discard unused size/grade variation.
    if family == 'rounded':
        font = instantiateVariableFont(font, {'opsz': 24, 'GRAD': 0}, inplace=True)
    dest = out / f'material-symbols-{family}-demo.woff2'
    font.save(dest)
    css = css.replace(f'./{source.name}', f'./{dest.name}')
    print(f'{family}: {len(glyphs)} named glyphs, {dest.stat().st_size} bytes')
(out / 'fonts.css').write_text(css, encoding='utf-8')
