#!/usr/bin/env python3
"""The file viewer's fixtures: one file for every kind docs/file-preview.md
names, and the awkward cases inside each.

Run from anywhere; writes into ./files next to this script. The output is
committed so preview-check does not need ffmpeg or PIL, and this is kept so
that changing a fixture is changing a line here rather than hand-editing a
binary. The two large files (a 50,000 line log, a 2 MB+ one) are made by
preview-check at run time instead: committing megabytes of generated text
buys nothing.
"""
import base64
import gzip
import io
import json
import os
import random
import shutil
import struct
import subprocess
import tarfile
import wave
import zipfile
import zlib

from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'files')
rng = random.Random(19)


def put(name, data):
    path = os.path.join(OUT, name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    mode = 'wb' if isinstance(data, bytes) else 'w'
    kw = {} if isinstance(data, bytes) else {'encoding': 'utf-8', 'newline': ''}
    with open(path, mode, **kw) as f:
        f.write(data)


def text():
    put('README.md', """# Fixture project

A paragraph with **bold**, *emphasis*, ~~struck~~, `code`, a [link](#tables)
and an autolink https://example.com.

## Tables

| left | centre | right |
|:-----|:------:|------:|
| a    |   b    |     c |
| 中文 |  ✓     |   1.5 |

## Lists

- one
  - nested
    - deeper
- two

1. first
2. second

- [x] done
- [ ] not yet

## Code

```ts
export function add(a: number, b: number): number {
  return a + b // a comment
}
```

## Images

![a pixel from the project](img/alpha.png)

![a remote image](https://example.com/remote.png)

## Raw HTML

<div onclick="alert(1)">raw html is shown as text</div>
<script>alert('no')</script>

## Footnotes

A claim.[^1]

[^1]: Its source.

> A quote, with a line
> that continues.
""")
    put('src/app.ts', """import { readFileSync } from 'node:fs'

/** A doc comment. */
export interface Thing {
  id: string
  count: number
}

const PATTERN = /^[a-z]+\\d*$/i
const template = `value: ${1 + 2}`

export class Store<T extends Thing> {
  private items = new Map<string, T>()

  add(item: T): void {
    if (!PATTERN.test(item.id)) throw new Error(`bad id ${item.id}`)
    this.items.set(item.id, item)
  }
}

export default readFileSync
""")
    put('src/main.go', """package main

import (
\t"fmt"
\t"os"
)

// main prints its arguments.
func main() {
\tfor i, a := range os.Args[1:] {
\t\tfmt.Printf("%d: %q\\n", i, a)
\t}
}
""")
    put('src/tool.py', """#!/usr/bin/env python3
\"\"\"A docstring.\"\"\"
import sys


def main(argv: list[str]) -> int:
    for a in argv:
        print(f"arg: {a!r}")  # a comment
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
""")
    put('src/style.css', """:root { --accent: #3b82f6; }
.card > h2::before { content: "§"; color: var(--accent); }
@media (prefers-color-scheme: dark) { :root { --accent: #60a5fa; } }
""")
    put('scripts/run.sh', """#!/bin/sh
set -eu
for f in "$@"; do
  echo "file: $f"  # quoted
done
""")
    put('Makefile', "all:\n\t@echo built\n\n.PHONY: all\n")
    put('Dockerfile', "FROM alpine:3.20\nRUN apk add --no-cache tmux\nCMD [\"tmux\"]\n")
    put('notes.unknownext', "A file with an extension nobody listed.\nIt is plain text.\n")
    put('changes.diff', """diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,5 +1,6 @@
 import { readFileSync } from 'node:fs'
-const OLD = 1
+const NEW = 2
+const ALSO = 3

 /** A doc comment. */
 export interface Thing {
""")
    put('data/config.json', """{
  "name": "fixture",
  "version": 3,
  "enabled": true,
  "ratio": 0.75,
  "nothing": null,
  "escaped": "tab\\there \\"quoted\\" \\u4e2d",
  "nested": { "list": [1, 2, 3], "deep": { "deeper": { "deepest": "yes" } } },
  "long": [""" + ", ".join(str(i) for i in range(500)) + """]
}
""")
    put('data/events.jsonl', "".join(
        '{"t":%d,"event":"%s","ok":%s}\n' % (i, rng.choice(['start', 'stop', 'tick']), 'true' if i % 3 else 'false')
        for i in range(40)))
    put('data/broken.json', '{"name": "fixture", "unclosed": [1, 2,\n')
    put('data/table.csv', 'id,name,note,amount\n'
        '1,Alice,"has, a comma",10.5\n'
        '2,Bob,"has ""quotes""",7\n'
        '3,"Carol","spans\ntwo lines",0\n'
        '4,中文名,ünïcödé,-3\n'
        + ''.join(f'{i},row{i},,{i * 1.25}\n' for i in range(5, 60)))
    put('data/table.tsv', 'id\tname\tvalue\n' + ''.join(f'{i}\tname {i}\t{i * i}\n' for i in range(30)))
    put('data/semicolon.csv', 'a;b;c\n1;2;3\n4;5;6\n')
    put('page.html', """<!doctype html>
<html><head><title>A page</title><style>body{font-family:serif;color:#333}</style></head>
<body><h1>A project's own page</h1><p id="p">static text</p>
<script>document.getElementById('p').textContent = 'scripts ran'</script>
</body></html>
""")
    put('img/icon.svg', """<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
  <circle cx="32" cy="32" r="28" fill="#3b82f6"/>
  <script>alert('svg script')</script>
  <text x="32" y="38" font-size="18" text-anchor="middle" fill="#fff">SVG</text>
</svg>
""")
    # Line endings, terminators and encodings.
    put('endings/crlf.txt', 'one\r\ntwo\r\nthree\r\n')
    put('endings/cr.txt', 'one\rtwo\rthree\r')
    put('endings/mixed.txt', 'one\r\ntwo\nthree\r\n')
    put('endings/no-final-newline.txt', 'one\ntwo\nthree')
    put('endings/empty.txt', '')
    put('endings/blank-lines.txt', '\n\n\n')
    put('encodings/latin1.txt', 'caf\xe9 na\xefve\n'.encode('latin-1'))
    put('encodings/utf16.txt', '﻿UTF-16 text\n'.encode('utf-16-le'))
    put('encodings/bom.txt', '﻿UTF-8 with a BOM\n'.encode('utf-8'))
    put('encodings/controls.txt', 'bell\x07 escape\x1b[31m red\x1b[0m nul-free\n')
    put('long/minified.js', 'var a=' + ';var '.join(f'v{i}=function(x){{return x*{i}}}' for i in range(4000)) + ';\n')
    put('long/wide-lines.txt', ''.join(('word ' * rng.randint(40, 400)).strip() + '\n' for _ in range(50)))
    # Names.
    put('names/中文 文件名.md', '# 中文标题\n\n一段中文。\n')
    put('names/emoji 🎉 name.txt', 'a file whose name has an emoji\n')
    put('names/with spaces and (parens).txt', 'spaces\n')
    put('names/.hidden', 'a dotfile\n')
    put('names/no-extension', 'no extension at all\n')
    put('names/' + 'very-long-name-' * 12 + '.txt', 'a long name\n')
    put('names/rtl ‮evil.txt', 'a name with a right-to-left override\n')


def images():
    os.makedirs(os.path.join(OUT, 'img'), exist_ok=True)
    im = Image.new('RGBA', (96, 64), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.ellipse((8, 8, 56, 56), fill=(59, 130, 246, 255))
    d.rectangle((48, 20, 88, 44), fill=(234, 88, 12, 160))
    im.save(os.path.join(OUT, 'img/alpha.png'))
    photo = Image.new('RGB', (320, 200))
    px = photo.load()
    for y in range(200):
        for x in range(320):
            px[x, y] = (x * 255 // 320, y * 255 // 200, 128)
    photo.save(os.path.join(OUT, 'img/photo.jpg'), quality=80)
    photo.save(os.path.join(OUT, 'img/photo.webp'), quality=70)
    frames = [Image.new('P', (40, 40), i * 40) for i in range(4)]
    frames[0].save(os.path.join(OUT, 'img/anim.gif'), save_all=True, append_images=frames[1:], duration=200, loop=0)
    # Taller and wider than any window: its top-left must be reachable
    # (「图片预览有bug 没法看到开头」).
    big = Image.new('RGB', (3000, 2400), (240, 240, 240))
    d = ImageDraw.Draw(big)
    d.rectangle((0, 0, 200, 60), fill=(220, 38, 38))
    d.text((10, 20), 'TOP-LEFT', fill=(255, 255, 255))
    d.rectangle((2800, 2340, 3000, 2400), fill=(22, 163, 74))
    big.save(os.path.join(OUT, 'img/huge.png'), optimize=True)
    Image.new('RGB', (1, 1), (0, 0, 0)).save(os.path.join(OUT, 'img/one-pixel.bmp'))
    Image.new('RGBA', (16, 16), (59, 130, 246, 255)).save(os.path.join(OUT, 'img/favicon.ico'))


def pdf():
    # Three pages, hand-written, so there is no generator dependency: text on
    # every page, a word that is only on page two for find to land on
    # ("lighthouse"), and a picture on page three, drawn from an image
    # XObject, so a page that is not only text is drawn too.
    objs = []

    def obj(body):
        objs.append(body)
        return len(objs)

    def stream(data, extra=b''):
        return obj(b'<< /Length %d %s>>\nstream\n%s\nendstream' % (len(data), extra, data))

    font = obj(b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
    w, h = 64, 48
    pixels = bytes(v for y in range(h) for x in range(w) for v in (x * 4, y * 5, 160))
    image = stream(zlib.compress(pixels),
                   b'/Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /DeviceRGB '
                   b'/BitsPerComponent 8 /Filter /FlateDecode ' % (w, h))
    lines = {
        1: [b'Fixture PDF, page 1', b'The first of three pages.'],
        2: [b'Fixture PDF, page 2', b'The word to find is lighthouse, and it is only here.'],
        3: [b'Fixture PDF, page 3', b'A picture, drawn below.'],
    }
    contents = []
    for n in (1, 2, 3):
        ops = b'BT /F1 24 Tf 72 720 Td (%s) Tj /F1 14 Tf 0 -32 Td (%s) Tj ET' % tuple(lines[n])
        if n == 3:
            ops += b' q 256 0 0 192 72 400 cm /Im1 Do Q'
        contents.append(stream(ops))
    pages_id = len(objs) + 4
    page_ids = [obj(b'<< /Type /Page /Parent %d 0 R /MediaBox [0 0 612 792] /Contents %d 0 R '
                    b'/Resources << /Font << /F1 %d 0 R >> /XObject << /Im1 %d 0 R >> >> >>'
                    % (pages_id, c, font, image)) for c in contents]
    assert obj(b'<< /Type /Pages /Kids [%s] /Count 3 >>' % b' '.join(b'%d 0 R' % p for p in page_ids)) == pages_id
    root = obj(b'<< /Type /Catalog /Pages %d 0 R >>' % pages_id)
    out = io.BytesIO()
    out.write(b'%PDF-1.4\n')
    offsets = []
    for i, body in enumerate(objs, 1):
        offsets.append(out.tell())
        out.write(b'%d 0 obj\n%s\nendobj\n' % (i, body))
    xref = out.tell()
    out.write(b'xref\n0 %d\n0000000000 65535 f \n' % (len(objs) + 1))
    for o in offsets:
        out.write(b'%010d 00000 n \n' % o)
    out.write(b'trailer\n<< /Size %d /Root %d 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(objs) + 1, root, xref))
    put('docs/manual.pdf', out.getvalue())

    # The same document behind a password, which pdf.js cannot open without
    # one: the viewer says so and offers the download. RC4 so pypdf needs no
    # crypto library to write it.
    from pypdf import PdfReader, PdfWriter
    w = PdfWriter(clone_from=PdfReader(io.BytesIO(out.getvalue())))
    w.encrypt(user_password='fixture', algorithm='RC4-128')
    locked = io.BytesIO()
    w.write(locked)
    put('docs/locked.pdf', locked.getvalue())
    # The magic and nothing a PDF is made of: found as a PDF by its first
    # bytes, and unreadable to pdf.js.
    # Its own generator, so the shared one draws the same bytes for every
    # fixture after this one as it did before this one existed.
    own = random.Random(7)
    put('docs/broken.pdf', b'%PDF-1.7\n' + bytes(own.getrandbits(8) for _ in range(2048)))


def notebook():
    # Every kind of cell and output the viewer draws: markdown, code with an
    # execution count and one without, stdout and stderr, a picture, a table
    # with both plain text and HTML, HTML alone with a script in it (drawn as
    # its source), and an error whose traceback carries terminal colours.
    png = io.BytesIO()
    Image.new('RGB', (48, 32), (37, 99, 235)).save(png, format='PNG')
    b64 = base64.b64encode(png.getvalue()).decode()
    cells = [
        {'cell_type': 'markdown', 'metadata': {}, 'source': ['# Notebook fixture\n', '\n', 'A *markdown* cell.']},
        {'cell_type': 'code', 'execution_count': 1, 'metadata': {}, 'source': ['def greet(name):\n', '    return f"hi {name}"\n', 'print(greet("nb"))'],
         'outputs': [{'output_type': 'stream', 'name': 'stdout', 'text': ['hi nb\n']},
                     {'output_type': 'stream', 'name': 'stderr', 'text': 'a warning on stderr\n'}]},
        {'cell_type': 'code', 'execution_count': 2, 'metadata': {}, 'source': 'plot()',
         'outputs': [{'output_type': 'display_data', 'metadata': {}, 'data': {'image/png': b64 + '\n', 'text/plain': ['<Figure 48x32>']}}]},
        {'cell_type': 'code', 'execution_count': 3, 'metadata': {}, 'source': 'df',
         'outputs': [{'output_type': 'execute_result', 'execution_count': 3, 'metadata': {},
                      'data': {'text/plain': ['   a  b\n', '0  1  2'], 'text/html': ['<table><tr><td>1</td></tr></table>']}}]},
        {'cell_type': 'code', 'execution_count': 4, 'metadata': {}, 'source': 'HTML(x)',
         'outputs': [{'output_type': 'display_data', 'metadata': {},
                      'data': {'text/html': '<b id="nb-html-rendered">bold</b><script>document.title="ran"</script>'}}]},
        {'cell_type': 'code', 'execution_count': 5, 'metadata': {}, 'source': '1/0',
         'outputs': [{'output_type': 'error', 'ename': 'ZeroDivisionError', 'evalue': 'division by zero',
                      'traceback': ['\x1b[0;31mZeroDivisionError\x1b[0m  Traceback (most recent call last)', 'Cell In[5], line 1']}]},
        {'cell_type': 'code', 'execution_count': None, 'metadata': {}, 'source': 'not_run_yet()', 'outputs': []},
    ]
    doc = {'nbformat': 4, 'nbformat_minor': 5, 'cells': cells,
           'metadata': {'kernelspec': {'name': 'python3', 'language': 'python', 'display_name': 'Python 3'},
                        'language_info': {'name': 'python'}}}
    put('notebooks/analysis.ipynb', json.dumps(doc, indent=1) + '\n')


def fonts():
    # One small face, "Vibepanel Fixture", in the four formats the viewer
    # draws a specimen of: every letter and digit a box of its own width, so
    # text set in it measures differently from any fallback, which is how the
    # check knows the face loaded. Generated rather than copied from the
    # system, so no font's licence comes into the repository with it.
    from fontTools.fontBuilder import FontBuilder
    from fontTools.pens.t2CharStringPen import T2CharStringPen
    from fontTools.pens.ttGlyphPen import TTGlyphPen
    from fontTools.ttLib import TTFont
    chars = [chr(c) for c in range(0x20, 0x7F)]
    names = ['.notdef'] + ['g%02x' % ord(c) for c in chars]

    def build(ttf):
        fb = FontBuilder(1000, isTTF=ttf)
        fb.setupGlyphOrder(names)
        fb.setupCharacterMap({ord(c): 'g%02x' % ord(c) for c in chars})
        glyphs, metrics = {}, {}
        for name in names:
            code = 0 if name == '.notdef' else int(name[1:], 16)
            width = 300 + (code * 37) % 700
            pen = TTGlyphPen(None) if ttf else T2CharStringPen(width, None)
            if code != 0x20:
                pen.moveTo((50, 0))
                pen.lineTo((50, 700))
                pen.lineTo((width - 50, 700))
                pen.lineTo((width - 50, 0))
                pen.closePath()
            glyphs[name] = pen.glyph() if ttf else pen.getCharString()
            metrics[name] = (width, 50)
        if ttf:
            fb.setupGlyf(glyphs)
        else:
            fb.setupCFF('VibepanelFixture-Regular', {'FullName': 'Vibepanel Fixture Regular'}, glyphs, {})
        fb.setupHorizontalMetrics(metrics)
        fb.setupHorizontalHeader(ascent=800, descent=-200)
        fb.setupNameTable({'familyName': 'Vibepanel Fixture', 'styleName': 'Regular',
                           'fullName': 'Vibepanel Fixture Regular', 'psName': 'VibepanelFixture-Regular'})
        fb.setupOS2(sTypoAscender=800, usWinAscent=800, usWinDescent=200)
        fb.setupPost()
        out = io.BytesIO()
        fb.save(out)
        return out.getvalue()

    ttf = io.BytesIO(build(True))
    put('fonts/fixture.ttf', ttf.getvalue())
    put('fonts/fixture.otf', build(False))
    # The same face again as WOFF (zlib) and WOFF2 (Brotli). fontTools needs
    # the brotli module for WOFF2; where it is missing, Node's zlib has
    # Brotli, so a stand-in module hands the work to it.
    try:
        import brotli  # noqa: F401
    except ImportError:
        import sys
        import types
        shim = types.ModuleType('brotli')
        node = ('const z=require("zlib");const b=require("fs").readFileSync(0);'
                'process.stdout.write(process.argv[1]==="c"?z.brotliCompressSync(b,{params:{[z.constants.BROTLI_PARAM_QUALITY]:11}}):z.brotliDecompressSync(b))')
        shim.compress = lambda data, **kw: subprocess.run(['node', '-e', node, 'c'], input=data, capture_output=True, check=True).stdout
        shim.decompress = lambda data: subprocess.run(['node', '-e', node, 'd'], input=data, capture_output=True, check=True).stdout
        shim.MODE_GENERIC, shim.MODE_TEXT, shim.MODE_FONT = 0, 1, 2
        sys.modules['brotli'] = shim
    for flavor in ('woff', 'woff2'):
        f = TTFont(io.BytesIO(ttf.getvalue()))
        f.flavor = flavor
        out = io.BytesIO()
        f.save(out)
        put('fonts/fixture.' + flavor, out.getvalue())


def media():
    os.makedirs(os.path.join(OUT, 'media'), exist_ok=True)
    rate = 8000
    with wave.open(os.path.join(OUT, 'media/tone.wav'), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        import math
        w.writeframes(b''.join(struct.pack('<h', int(8000 * math.sin(2 * math.pi * 440 * i / rate))) for i in range(rate // 2)))
    ff = ['ffmpeg', '-v', 'error', '-y']
    subprocess.run(ff + ['-i', os.path.join(OUT, 'media/tone.wav'), '-c:a', 'libmp3lame', '-b:a', '32k',
                         os.path.join(OUT, 'media/tone.mp3')], check=True)
    subprocess.run(ff + ['-i', os.path.join(OUT, 'media/tone.wav'), '-c:a', 'libopus', '-b:a', '16k',
                         os.path.join(OUT, 'media/tone.ogg')], check=True)
    src = ['-f', 'lavfi', '-i', 'testsrc=duration=1:size=160x120:rate=10']
    subprocess.run(ff + src + ['-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-crf', '40',
                               os.path.join(OUT, 'media/clip.mp4')], check=True)
    subprocess.run(ff + src + ['-c:v', 'libvpx-vp9', '-crf', '50', '-b:v', '0',
                               os.path.join(OUT, 'media/clip.webm')], check=True)


def archives():
    os.makedirs(os.path.join(OUT, 'archives'), exist_ok=True)
    with zipfile.ZipFile(os.path.join(OUT, 'archives/bundle.zip'), 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('a.txt', 'a\n')
        z.writestr('dir/b.txt', 'b\n')
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w') as t:
        data = b'inside a tarball\n'
        info = tarfile.TarInfo('inside.txt')
        info.size = len(data)
        info.mtime = 0
        t.addfile(info, io.BytesIO(data))
    put('archives/bundle.tar', buf.getvalue())
    put('archives/bundle.tar.gz', gzip.compress(buf.getvalue(), mtime=0))
    put('archives/log.gz', gzip.compress(b'a compressed log\n' * 50, mtime=0))
    # A release as it is usually packed: everything inside one directory,
    # which the viewer opens on its own (7c), with a directory below that.
    stamp = (2024, 3, 1, 12, 30, 0)
    with zipfile.ZipFile(os.path.join(OUT, 'archives/project.zip'), 'w', zipfile.ZIP_DEFLATED) as z:
        for name, body in [
            ('pkg-1.0/README.md', '# pkg\n'),
            ('pkg-1.0/src/main.go', 'package main\n'),
            ('pkg-1.0/src/util/strings.go', 'package util\n'),
            ('pkg-1.0/docs/guide.md', '# guide\n' * 40),
            ('pkg-1.0/needle-in-docs.txt', 'x\n'),
        ]:
            z.writestr(zipfile.ZipInfo(name, stamp), body)
    # Names an extractor would be led outside its directory by, beside one
    # that is fine: the viewer lists them whole and marks them.
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w', format=tarfile.USTAR_FORMAT) as t:
        for name in ['fine.txt', '../escape.txt', '/etc/absolute.txt']:
            info = tarfile.TarInfo(name)
            info.size = 2
            info.mtime = 1700000000
            t.addfile(info, io.BytesIO(b'x\n'))
    put('archives/climbs.tar', buf.getvalue())


def database():
    """A SQLite database with every kind of cell the listing sends, more rows
    than it sends, a view, a trigger and an empty table (7c)."""
    import sqlite3
    path = os.path.join(OUT, 'db/app.sqlite')
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if os.path.exists(path):
        os.remove(path)
    db = sqlite3.connect(path)
    db.executescript('''
        CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT, age INTEGER, photo BLOB, note TEXT, big INTEGER, score REAL);
        CREATE TABLE orders (id INTEGER PRIMARY KEY, person INTEGER REFERENCES people(id), total REAL);
        CREATE TABLE empty (id INTEGER);
        CREATE VIEW adults AS SELECT id, name FROM people WHERE age >= 18;
        CREATE TRIGGER stamp AFTER INSERT ON orders BEGIN UPDATE people SET note = 'ordered' WHERE id = new.person; END;
    ''')
    for i in range(1, 251):
        db.execute('INSERT INTO people VALUES (?, ?, ?, ?, ?, ?, ?)', (
            i,
            None if i == 2 else f'person {i}',
            i % 60,
            bytes(4096) if i == 1 else None,
            'NULL' if i == 3 else ('long ' * 300 if i == 4 else None),
            2 ** 60 if i == 5 else i,
            float('inf') if i == 6 else i / 4,
        ))
    # Persons 11 to 20, not 1 to 10: the trigger above rewrites the note of
    # whoever orders, and the notes the check reads -- the literal 'NULL' on
    # person 3, the long text on person 4 -- are on the first ten.
    db.executemany('INSERT INTO orders (person, total) VALUES (?, ?)', [(i, i * 1.5) for i in range(11, 21)])
    db.commit()
    # One file, nothing beside it: the default journal is gone after commit.
    db.execute('PRAGMA journal_mode=DELETE')
    db.close()


def binary():
    put('bin/random.bin', bytes(rng.getrandbits(8) for _ in range(4096)))
    # An ELF header followed by zeros: a binary that starts like an executable.
    put('bin/program', b'\x7fELF\x02\x01\x01' + bytes(1017))
    put('bin/sqlite.db', b'SQLite format 3\x00' + bytes(2032))
    put('bin/zlib.dat', zlib.compress(b'x' * 10000))


# ── slides ────────────────────────────────────────────────────────────────
# A deck written part by part, so every thing the viewer draws is in it on
# purpose and named: placeholders that inherit their place from the layout,
# theme colours with modifiers, levels and numbering, shapes, a group, a
# cropped picture and a round one, a picture in a format no browser draws, a
# linked one, a table in the default style with a merge, a chart from its
# cached numbers, a hidden slide, vertical Chinese, notes, and both kinds of
# link. Each slide's words are distinct, so preview-check can find them.

NS = ('xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
      'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"')
RT = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'


def rels(items):
    body = ''.join(
        f'<Relationship Id="{i}" Type="{RT}/{t}" Target="{tg}"{" TargetMode=\"External\"" if ext else ""}/>'
        for i, t, tg, ext in items)
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + body + '</Relationships>')


def xfrm(x, y, w, h, extra=''):
    e = 12700  # points to EMU
    return f'<a:xfrm{extra}><a:off x="{x*e}" y="{y*e}"/><a:ext cx="{w*e}" cy="{h*e}"/></a:xfrm>'


def sp(id_, name, x=None, y=None, w=None, h=None, ph=None, geom='rect', fill='', ln='', body='', av='', rot=''):
    nvpr = f'<p:nvPr><p:ph {ph}/></p:nvPr>' if ph else '<p:nvPr/>'
    pos = xfrm(x, y, w, h, rot) if x is not None else ''
    geo = '' if ph and x is None else f'<a:prstGeom prst="{geom}"><a:avLst>{av}</a:avLst></a:prstGeom>'
    tx = f'<p:txBody><a:bodyPr/><a:lstStyle/>{body}</p:txBody>' if body else ''
    return (f'<p:sp><p:nvSpPr><p:cNvPr id="{id_}" name="{name}"/><p:cNvSpPr/>{nvpr}</p:nvSpPr>'
            f'<p:spPr>{pos}{geo}{fill}{ln}</p:spPr>{tx}</p:sp>')


def para(*runs, ppr=''):
    return f'<a:p>{ppr}' + ''.join(runs) + '</a:p>'


def run(t, rpr='<a:rPr lang="en-US"/>'):
    return f'<a:r>{rpr}<a:t>{t}</a:t></a:r>'


def slide_xml(tree, extra_attrs='', bg=''):
    return (f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld {NS}{extra_attrs}><p:cSld>{bg}<p:spTree>'
            '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
            f'{tree}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>')


def slides():
    theme = (f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme {NS} name="Fixture"><a:themeElements>'
             '<a:clrScheme name="Fixture"><a:dk1><a:sysClr val="windowText" lastClr="1B1B18"/></a:dk1>'
             '<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="12694B"/></a:dk2>'
             '<a:lt2><a:srgbClr val="EFEEE8"/></a:lt2><a:accent1><a:srgbClr val="12694B"/></a:accent1>'
             '<a:accent2><a:srgbClr val="FF8A5B"/></a:accent2><a:accent3><a:srgbClr val="3E7CB1"/></a:accent3>'
             '<a:accent4><a:srgbClr val="E0B53A"/></a:accent4><a:accent5><a:srgbClr val="8C5E3C"/></a:accent5>'
             '<a:accent6><a:srgbClr val="5B8C5A"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink>'
             '<a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme>'
             '<a:fontScheme name="Fixture"><a:majorFont><a:latin typeface="Georgia"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>'
             '<a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>'
             '<a:fmtScheme name="Fixture"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
             '<a:solidFill><a:schemeClr val="phClr"><a:tint val="50000"/></a:schemeClr></a:solidFill>'
             '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>'
             '<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>'
             '<a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>'
             '<a:ln w="28575"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>'
             '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle>'
             '<a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>'
             '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
             '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>')
    lvl = lambda n, sz, mar, extra='': (f'<a:lvl{n}pPr marL="{mar}" indent="-228600">{extra}<a:defRPr sz="{sz}">'
                                        f'<a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl{n}pPr>')
    master = (f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster {NS}><p:cSld>'
              '<p:bg><p:bgPr><a:gradFill><a:gsLst><a:gs pos="0"><a:schemeClr val="bg1"/></a:gs>'
              '<a:gs pos="100000"><a:schemeClr val="bg2"/></a:gs></a:gsLst><a:lin ang="5400000"/></a:gradFill></p:bgPr></p:bg><p:spTree>'
              '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
              + sp(2, 'Title', 40, 30, 640, 70, ph='type="title"')
              + sp(3, 'Body', 40, 120, 640, 360, ph='type="body" idx="1"')
              # A band along the bottom of every slide: the master's own art.
              + sp(4, 'Band', 0, 528, 720, 12, fill='<a:solidFill><a:schemeClr val="accent1"/></a:solidFill>')
              + '</p:spTree></p:cSld>'
              '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" '
              'accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
              '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/><p:sldLayoutId id="2147483650" r:id="rId2"/></p:sldLayoutIdLst>'
              '<p:txStyles><p:titleStyle><a:lvl1pPr algn="l"><a:defRPr sz="3600" b="1"><a:solidFill><a:schemeClr val="tx2"/></a:solidFill>'
              '<a:latin typeface="+mj-lt"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle>'
              + lvl(1, 2400, 228600, '<a:buFont typeface="Arial"/><a:buChar char="&#8226;"/>')
              + lvl(2, 2000, 685800, '<a:buFont typeface="Arial"/><a:buChar char="&#8211;"/>')
              + lvl(3, 1800, 1143000, '<a:buFont typeface="Arial"/><a:buChar char="&#8226;"/>')
              + '</p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>')
    layout = lambda name, tree: (f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout {NS}><p:cSld name="{name}"><p:spTree>'
                                 '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
                                 + tree + '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>')
    title_layout = layout('Title Slide',
                          sp(2, 'Title', 60, 170, 600, 90, ph='type="ctrTitle"')
                          + sp(3, 'Subtitle', 60, 270, 600, 50, ph='type="subTitle" idx="1"'))
    content_layout = layout('Title and Content', sp(2, 'Title', 40, 30, 640, 70, ph='type="title"')
                            + sp(3, 'Content', 40, 120, 640, 380, ph='idx="1"'))

    notes = lambda text: (f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notes {NS}><p:cSld><p:spTree>'
                          '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
                          + sp(2, 'Notes', 0, 0, 500, 300, ph='type="body" idx="1"', body=para(run(text)))
                          + '</p:spTree></p:cSld></p:notes>')

    S = []
    # 1. The title slide: both placeholders take their places from the layout.
    S.append((slide_xml(sp(2, 'Title', ph='type="ctrTitle"', body=para(run('Quarterly fixture deck')))
                        + sp(3, 'Subtitle', ph='type="subTitle" idx="1"', body=para(run('Drawn from the file, nothing fetched')))),
              [('rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml', False),
               ('rId2', 'notesSlide', '../notesSlides/notesSlide1.xml', False)],
              notes('Speaker notes say welcome to the fixture.')))
    # 2. Levels, numbering, run styles, and both kinds of link.
    bullets = ''.join([
        para(run('First level point')),
        para(run('Second level, '), run('bold', '<a:rPr lang="en-US" b="1"/>'), run(' and '),
             run('accent italic', '<a:rPr lang="en-US" i="1"><a:solidFill><a:schemeClr val="accent2"><a:lumMod val="75000"/></a:schemeClr></a:solidFill></a:rPr>'),
             ppr='<a:pPr lvl="1"/>'),
        para(run('Numbered one'), ppr='<a:pPr marL="342900" indent="-342900"><a:buAutoNum type="arabicPeriod"/></a:pPr>'),
        para(run('Numbered two'), ppr='<a:pPr marL="342900" indent="-342900"><a:buAutoNum type="arabicPeriod"/></a:pPr>'),
        para(run('A link outside', '<a:rPr lang="en-US"><a:hlinkClick r:id="rId3"/></a:rPr>'),
             run(' and '), run('a jump to the table', '<a:rPr lang="en-US"><a:hlinkClick r:id="rId4" action="ppaction://hlinksldjump"/></a:rPr>')),
    ])
    S.append((slide_xml(sp(2, 'Title', ph='type="title"', body=para(run('Levels and numbering')))
                        + sp(3, 'Content', ph='idx="1"', body=bullets)),
              [('rId1', 'slideLayout', '../slideLayouts/slideLayout2.xml', False),
               ('rId2', 'notesSlide', '../notesSlides/notesSlide2.xml', False),
               ('rId3', 'hyperlink', 'https://example.com/never-fetched', True),
               ('rId4', 'slide', 'slide5.xml', False)],
              notes('Second slide notes mention the numbering.')))
    # 3. Shapes: geometry, gradient, shadow, arrow, a group, rotation.
    grad = ('<a:gradFill><a:gsLst><a:gs pos="0"><a:schemeClr val="accent1"/></a:gs>'
            '<a:gs pos="100000"><a:schemeClr val="accent3"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill>')
    shadow = '<a:effectLst><a:outerShdw blurRad="76200" dist="38100" dir="2700000"><a:srgbClr val="000000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw></a:effectLst>'
    centre = lambda t, c='FFFFFF': para(run(t, f'<a:rPr lang="en-US" sz="1600" b="1"><a:solidFill><a:srgbClr val="{c}"/></a:solidFill></a:rPr>'), ppr='<a:pPr algn="ctr"/>')
    group = ('<p:grpSp><p:nvGrpSpPr><p:cNvPr id="20" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr>'
             '<a:xfrm><a:off x="6096000" y="4064000"/><a:ext cx="2540000" cy="1016000"/><a:chOff x="0" y="0"/><a:chExt cx="5080000" cy="2032000"/></a:xfrm></p:grpSpPr>'
             + sp(21, 'Group left', 0, 0, 180, 160, geom='ellipse', fill='<a:solidFill><a:schemeClr val="accent4"/></a:solidFill>')
             + sp(22, 'Group right', 220, 0, 180, 160, geom='diamond', fill='<a:solidFill><a:schemeClr val="accent5"/></a:solidFill>')
             + '</p:grpSp>')
    S.append((slide_xml(sp(2, 'Title', ph='type="title"', body=para(run('Shapes on a slide')))
                        + sp(4, 'Rounded', 40, 120, 200, 110, geom='roundRect', fill=grad, body=centre('Gradient box'))
                        + sp(5, 'Ellipse', 270, 120, 150, 110, geom='ellipse',
                             fill='<a:solidFill><a:schemeClr val="accent2"/></a:solidFill>' + shadow, body=centre('Oval', '1B1B18'))
                        + sp(6, 'Arrow', 450, 140, 200, 70, geom='rightArrow', fill='<a:solidFill><a:schemeClr val="accent3"/></a:solidFill>')
                        + sp(7, 'Star', 60, 280, 120, 120, geom='star5', fill='<a:solidFill><a:srgbClr val="E0B53A"/></a:solidFill>',
                             ln='<a:ln w="19050"><a:solidFill><a:srgbClr val="8C5E3C"/></a:solidFill></a:ln>')
                        + sp(8, 'Connector', 220, 300, 200, 80, geom='line',
                             ln='<a:ln w="28575"><a:solidFill><a:schemeClr val="tx2"/></a:solidFill><a:prstDash val="dash"/><a:tailEnd type="triangle"/></a:ln>')
                        + sp(9, 'Tilted', 440, 250, 200, 50, rot=' rot="-600000"', fill='<a:noFill/>',
                             ln='<a:ln w="12700"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:ln>', body=centre('Tilted label', '12694B'))
                        + group),
              [('rId1', 'slideLayout', '../slideLayouts/slideLayout2.xml', False)], None))
    # 4. Pictures: cropped, round, a format browsers do not draw, a linked one.
    pic = lambda id_, name, rid, x, y, w, h, extra='', geom='rect', link=False: (
        f'<p:pic><p:nvPicPr><p:cNvPr id="{id_}" name="{name}" descr="{name}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>'
        f'<p:blipFill><a:blip r:{"link" if link else "embed"}="{rid}"/>{extra}<a:stretch><a:fillRect/></a:stretch></p:blipFill>'
        f'<p:spPr>{xfrm(x, y, w, h)}<a:prstGeom prst="{geom}"><a:avLst/></a:prstGeom></p:spPr></p:pic>')
    S.append((slide_xml(sp(2, 'Title', ph='type="title"', body=para(run('Pictures from the file')))
                        + pic(10, 'Cropped photo', 'rId2', 40, 130, 260, 180, '<a:srcRect l="10000" t="10000" r="10000" b="10000"/>')
                        + pic(11, 'Round photo', 'rId2', 330, 130, 180, 180, geom='ellipse')
                        + pic(12, 'Vector drawing', 'rId3', 540, 130, 140, 100)
                        + pic(13, 'Linked picture', 'rId4', 540, 250, 140, 100, link=True)),
              [('rId1', 'slideLayout', '../slideLayouts/slideLayout2.xml', False),
               ('rId2', 'image', '../media/image1.png', False),
               ('rId3', 'image', '../media/image2.emf', False),
               ('rId4', 'image', 'https://example.com/never-fetched.png', True)], None))
    # 5. A table in the default style, with a merged header.
    cell = lambda t, extra='': f'<a:tc{extra}><a:txBody><a:bodyPr/><a:lstStyle/>{para(run(t))}</a:txBody><a:tcPr/></a:tc>'
    merged = '<a:tc hMerge="1"><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></a:txBody><a:tcPr/></a:tc>'
    rows = (f'<a:tr h="508000">{cell("Region")}{cell("Quarter totals", " gridSpan=\"2\"")}{merged}</a:tr>'
            + ''.join(f'<a:tr h="406400">{cell(r)}{cell(a)}{cell(b)}</a:tr>' for r, a, b in
                      [('North', '120', '135'), ('South', '98', '110'), ('East', '143', '150')]))
    table = ('<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="30" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>'
             f'<p:xfrm><a:off x="508000" y="1651000"/><a:ext cx="7620000" cy="2133600"/></p:xfrm><a:graphic>'
             '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl>'
             '<a:tblPr firstRow="1" bandRow="1"><a:tableStyleId>{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}</a:tableStyleId></a:tblPr>'
             '<a:tblGrid><a:gridCol w="2540000"/><a:gridCol w="2540000"/><a:gridCol w="2540000"/></a:tblGrid>'
             + rows + '</a:tbl></a:graphicData></a:graphic></p:graphicFrame>')
    S.append((slide_xml(sp(2, 'Title', ph='type="title"', body=para(run('A table of regions'))) + table),
              [('rId1', 'slideLayout', '../slideLayouts/slideLayout2.xml', False)], None))
    # 6. A chart, from the numbers cached with it.
    chart_frame = ('<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="40" name="Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>'
                   '<p:xfrm><a:off x="508000" y="1524000"/><a:ext cx="8128000" cy="4826000"/></p:xfrm><a:graphic>'
                   '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">'
                   '<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rId2"/></a:graphicData></a:graphic></p:graphicFrame>')
    S.append((slide_xml(sp(2, 'Title', ph='type="title"', body=para(run('Revenue by quarter'))) + chart_frame),
              [('rId1', 'slideLayout', '../slideLayouts/slideLayout2.xml', False),
               ('rId2', 'chart', '../charts/chart1.xml', False)], None))
    # 7. Hidden: in the file and in the rail, skipped when presenting.
    S.append((slide_xml(sp(2, 'Title', ph='type="title"', body=para(run('A hidden slide')))
                        + sp(3, 'Content', ph='idx="1"', body=para(run('Only for the appendix'))), ' show="0"'),
              [('rId1', 'slideLayout', '../slideLayouts/slideLayout2.xml', False)], None))
    # 8. Chinese, across and down.
    vert = ('<p:sp><p:nvSpPr><p:cNvPr id="50" name="Vertical"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>'
            + xfrm(560, 120, 80, 380) + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>'
            '<p:txBody><a:bodyPr vert="eaVert"/><a:lstStyle/>' + para(run('竖排的中文标题', '<a:rPr lang="zh-CN" sz="2800"/>')) + '</p:txBody></p:sp>')
    S.append((slide_xml(sp(2, 'Title', ph='type="title"', body=para(run('中文幻灯片', '<a:rPr lang="zh-CN"/>')))
                        + sp(3, 'Content', 40, 120, 480, 380, ph='idx="1"',
                             body=para(run('第一点：从文件里画出来', '<a:rPr lang="zh-CN"/>')) + para(run('第二点：不加载外部资源', '<a:rPr lang="zh-CN"/>')))
                        + vert),
              [('rId1', 'slideLayout', '../slideLayouts/slideLayout2.xml', False)], None))

    cats = ['Q1', 'Q2', 'Q3', 'Q4']
    ser = lambda i, name, vals, color: (
        f'<c:ser><c:idx val="{i}"/><c:order val="{i}"/><c:tx><c:strRef><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>{name}</c:v></c:pt></c:strCache></c:strRef></c:tx>'
        f'<c:spPr><a:solidFill><a:schemeClr val="{color}"/></a:solidFill></c:spPr>'
        '<c:cat><c:strRef><c:strCache><c:ptCount val="4"/>' + ''.join(f'<c:pt idx="{k}"><c:v>{c}</c:v></c:pt>' for k, c in enumerate(cats)) + '</c:strCache></c:strRef></c:cat>'
        '<c:val><c:numRef><c:numCache><c:ptCount val="4"/>' + ''.join(f'<c:pt idx="{k}"><c:v>{v}</c:v></c:pt>' for k, v in enumerate(vals)) + '</c:numCache></c:numRef></c:val></c:ser>')
    chart = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" '
             'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:autoTitleDeleted val="1"/><c:plotArea>'
             '<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>'
             + ser(0, 'Product', [120, 135, 150, 170], 'accent1') + ser(1, 'Services', [80, 95, 90, 110], 'accent2')
             + '</c:barChart></c:plotArea><c:legend><c:legendPos val="b"/></c:legend></c:chart></c:chartSpace>')

    n = len(S)
    pres = (f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation {NS}>'
            '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>'
            + ''.join(f'<p:sldId id="{256 + i}" r:id="rId{10 + i}"/>' for i in range(n))
            + '</p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>')
    pres_rels = rels([('rId1', 'slideMaster', 'slideMasters/slideMaster1.xml', False),
                      ('rId2', 'theme', 'theme/theme1.xml', False)]
                     + [(f'rId{10 + i}', 'slide', f'slides/slide{i + 1}.xml', False) for i in range(n)])
    png = io.BytesIO()
    img = Image.new('RGB', (320, 220), (18, 105, 75))
    d = ImageDraw.Draw(img)
    for k in range(0, 320, 40):
        d.rectangle([k, 0, k + 19, 220], fill=(255, 138, 91))
    d.ellipse([110, 60, 210, 160], fill=(255, 255, 255))
    img.save(png, 'PNG')
    ct = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
          '<Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>'
          '<Default Extension="emf" ContentType="image/x-emf"/>'
          '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>')
    parts = {
        '[Content_Types].xml': ct,
        '_rels/.rels': rels([('rId1', 'officeDocument', 'ppt/presentation.xml', False)]),
        'ppt/presentation.xml': pres,
        'ppt/_rels/presentation.xml.rels': pres_rels,
        'ppt/theme/theme1.xml': theme,
        'ppt/slideMasters/slideMaster1.xml': master,
        'ppt/slideMasters/_rels/slideMaster1.xml.rels': rels([('rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml', False),
                                                             ('rId2', 'slideLayout', '../slideLayouts/slideLayout2.xml', False),
                                                             ('rId3', 'theme', '../theme/theme1.xml', False)]),
        'ppt/slideLayouts/slideLayout1.xml': title_layout,
        'ppt/slideLayouts/slideLayout2.xml': content_layout,
        'ppt/slideLayouts/_rels/slideLayout1.xml.rels': rels([('rId1', 'slideMaster', '../slideMasters/slideMaster1.xml', False)]),
        'ppt/slideLayouts/_rels/slideLayout2.xml.rels': rels([('rId1', 'slideMaster', '../slideMasters/slideMaster1.xml', False)]),
        'ppt/charts/chart1.xml': chart,
        'ppt/media/image1.png': png.getvalue(),
        # The header of an EMF and nothing a browser can draw.
        'ppt/media/image2.emf': b'\x01\x00\x00\x00' + bytes(80),
    }
    for i, (xml, rel, note) in enumerate(S):
        parts[f'ppt/slides/slide{i + 1}.xml'] = xml
        parts[f'ppt/slides/_rels/slide{i + 1}.xml.rels'] = rels(rel)
        if note:
            parts[f'ppt/notesSlides/notesSlide{i + 1}.xml'] = note
    os.makedirs(os.path.join(OUT, 'slides'), exist_ok=True)
    stamp = (2026, 12, 1, 0, 0, 0)
    with zipfile.ZipFile(os.path.join(OUT, 'slides/deck.pptx'), 'w', zipfile.ZIP_DEFLATED) as z:
        for name, body in parts.items():
            z.writestr(zipfile.ZipInfo(name, stamp), body, zipfile.ZIP_DEFLATED)
    # A presentation by its parts' names that is nothing inside: the viewer's
    # "could not be read" or "no slides", never a blank stage.
    with zipfile.ZipFile(os.path.join(OUT, 'slides/broken.pptx'), 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr(zipfile.ZipInfo('[Content_Types].xml', stamp), ct)
        z.writestr(zipfile.ZipInfo('ppt/presentation.xml', stamp), '<p:presentation><p:sldIdLst><p:sldId r:id="rId9"/>')


if __name__ == '__main__':
    if os.path.isdir(OUT):
        shutil.rmtree(OUT)
    os.makedirs(OUT)
    text()
    images()
    pdf()
    notebook()
    fonts()
    media()
    archives()
    database()
    binary()
    slides()
