# Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
"""Optional maintainer tool. Never called by npm install or a build.

Use the pinned canvas CycloneDX inventory. Read only notice files from verified
crate archives and the upstream files at the revisions recorded by the SBOM.
"""
import base64
import concurrent.futures
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import tarfile
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[1]
INPUT = ROOT / 'node_modules/@napi-rs/canvas-darwin-arm64/sbom.cdx.json'
OUTPUT = ROOT / 'third-party/native-canvas.txt'
FILES = {
    'expat': ['expat/COPYING'], 'freetype': ['LICENSE.TXT', 'docs/FTL.TXT'],
    'brotli': ['LICENSE'], 'harfbuzz': ['COPYING'], 'icu': ['LICENSE'],
    'libjxl': ['LICENSE'], 'highway': ['LICENSE'], 'libjpeg-turbo': ['LICENSE.md', 'README.ijg'],
    'libpng': ['LICENSE'], 'libwebp': ['COPYING'], 'wuffs': ['LICENSE'],
    'zlib': ['LICENSE'],
}


def download(url):
    return subprocess.check_output(['curl', '--proto', '=https', '-fsSL', '--retry', '2',
                                    '--max-time', '60', url])


def notices(component):
    name, version = component['name'], component['version']
    if not re.fullmatch(r'[A-Za-z0-9_-]+', name) or not re.fullmatch(r'[A-Za-z0-9.+_-]+', version):
        raise ValueError(name)
    if component['purl'].startswith('pkg:cargo/'):
        if name in ('canvas', 'skia-fontations'):
            return 'https://github.com/Brooooooklyn/canvas/tree/5246bbf5573fdf53b5672a4d096d4d8fa660a406', {}
        url = f'https://static.crates.io/crates/{name}/{name}-{version}.crate'
        data = download(url)
        checksum = next(h['content'] for h in component['hashes'] if h['alg'] == 'SHA-256')
        if hashlib.sha256(data).hexdigest() != checksum:
            raise ValueError('Checksum mismatch for ' + name)
        with tarfile.open(fileobj=io.BytesIO(data)) as archive:
            return url, {entry.name.split('/', 1)[1]: archive.extractfile(entry).read()
                         for entry in archive if entry.isfile() and
                         re.fullmatch(r'[^/]+/(?:licen[cs]e|notice|copying|copyright)(?:[._-].*)?', entry.name, re.I)}
    origin = parse_qs(urlsplit(component['purl']).query)['repository_url'][0]
    if urlsplit(origin).hostname not in ('chromium.googlesource.com', 'skia.googlesource.com'):
        raise ValueError(origin)
    url = f'{origin}/+/{version}'
    return url, {f: base64.b64decode(download(f'{url}/{f}?format=TEXT'), validate=True)
                 for f in FILES[name]}


def main():
    pkg = json.loads((INPUT.parent / 'package.json').read_text(encoding='utf8'))
    if pkg['version'] != '1.1.0':
        raise ValueError('Update the canvas source revision and audit the new inventory first')
    components = sorted((x for x in json.loads(INPUT.read_text(encoding='utf8'))['components']
                         if x['type'] == 'library'), key=lambda x: x['name'])
    if len(components) != 141:
        raise ValueError('Unexpected native inventory, review before regenerating')
    paragraphs = ['Native canvas components • @napi-rs/canvas 1.1.0',
                  'This inventory includes build dependencies. Actual contents vary by target.',
                  'Source archives for MPL-2.0 components are linked under their names.']
    seen = {}
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        for item, future in [(x, pool.submit(notices, x)) for x in components]:
            title = item['name'] + ' ' + item['version']
            url, files = future.result()
            terms = [x.get('expression') or x['license']['id'] for x in item.get('licenses', [])]
            paragraphs.append(title + '\n' + (' / '.join(terms) or 'See upstream source') + '\n' + url)
            if not files:
                print('No root notice:', title)
            for filename, data in sorted(files.items()):
                text = data.decode('utf8').strip().replace('\r\n', '\n')
                if text in seen:
                    paragraphs.append(filename + ' — same text as ' + seen[text])
                else:
                    seen[text] = title + ' / ' + filename
                    paragraphs.append(filename + '\n' + text)
    output = '\n\n'.join(paragraphs)
    OUTPUT.write_text('\n'.join(line.rstrip() for line in output.splitlines()).rstrip() + '\n', encoding='utf8')


if __name__ == '__main__':
    main()
