# Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
"""Rebuild the Grid SPZ decoder. Default mode verifies the checked-in bytes."""
import argparse
import hashlib
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / 'packages/spz'
SDK = '4.0.23'
SOURCES = {
    'spz': ('adobe/spz', '6694741c33d96d2883849bd3470d17f04849cdda',
            '9d8eb261bf963aff75570b42e008de038169954b7c0a98164be091f197284f0d'),
    'zlib': ('madler/zlib', 'refs/tags/v1.3.2',
             'b99a0b86c0ba9360ec7e78c4f1e43b1cbdf1e6936c8fa0f6835c0cd694a495a1'),
    'zstd': ('facebook/zstd', 'refs/tags/v1.5.7',
             '37d7284556b20954e56e1ca85b80226768902e2edabd3b649e9e72c0c9012ee3'),
}


def unpack(work, archives):
    for name, (repo, ref, digest) in SOURCES.items():
        archive = (archives or work) / (name + '.tar.gz')
        if not archives:
            url = f'https://codeload.github.com/{repo}/tar.gz/{ref}'
            subprocess.run(['curl', '-fsSL', '--proto', '=https', url, '-o', archive], check=True)
        if hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
            raise SystemExit(f'Unexpected archive for {repo} at {ref}')
        (work / name).mkdir()
        subprocess.run(['tar', '-xzf', archive.resolve(), '--strip-components', '1',
                        '-C', work / name], check=True)


def compile_decoder(work):
    # Remove the encoder registration in the ephemeral source tree. Link-time
    # dead-code elimination discards its implementation and compression paths.
    bindings = work / 'spz/src/emscripten/spz-bindings.cc'
    source = bindings.read_text()
    export = 'emscripten::function("saveSpzToBuffer", &saveSpzToBuffer);'
    if source.count(export) != 1:
        raise SystemExit('Review upstream encoder binding')
    bindings.write_text(source.replace(export, '// Grid: decoder only.'))
    flags = ['-O3', '-flto', '-DNDEBUG', '-Izlib', '-Izstd/lib']
    c = ['zlib/' + f + '.c' for f in ('adler32', 'crc32', 'inffast', 'inflate', 'inftrees', 'zutil')]
    c += ['zstd/lib/common/' + f + '.c' for f in
          ('debug', 'entropy_common', 'error_private', 'fse_decompress', 'xxhash', 'zstd_common')]
    c += sorted(str(f.relative_to(work)) for f in (work / 'zstd/lib/decompress').glob('*.c'))
    subprocess.run(['emcc', *flags, '-DZSTD_DISABLE_ASM', '-c', *c], cwd=work, check=True)
    cpp = ['spz/src/cc/' + f + '.cc' for f in ('load-spz', 'splat-types', 'splat-c-types')]
    cpp += ['spz/extensions/cc/' + f + '.cc' for f in
            ('splat-extensions', 'safe-orbit-camera-adobe', 'coordinate-system-adobe')]
    cpp += ['spz/src/emscripten/spz-bindings.cc', 'spz/extensions/emscripten/splat-extensions.cc']
    subprocess.run(['em++', *flags, '-std=c++17', '-DSPZ_BUILD_EXTENSIONS',
                    '-Ispz', '-Ispz/src/cc', '-Ispz/extensions/cc', *cpp,
                    *[Path(f).stem + '.o' for f in c], '--bind', '-sMODULARIZE=1',
                    '-sEXPORT_NAME=createSpzModule', '-sEXPORT_ES6=1', '-sENVIRONMENT=web,worker',
                    '-sALLOW_MEMORY_GROWTH=1', '-sSINGLE_FILE=1', '-sSINGLE_FILE_BINARY_ENCODE=0',
                    '-sFILESYSTEM=0', '-o', 'decoder.js'], cwd=work, check=True)
    return (work / 'decoder.js').read_bytes()


def notices(work, sdk):
    entries = []
    def include(title, path, header=False):
        text = path.read_text().strip()
        if header:
            text = text.split('*/', 1)[0].removeprefix('/*').strip()
            if not text.startswith('MIT License'):
                raise SystemExit(f'Review source header in {path}')
        entries.append(title + '\n\n' + '\n'.join(line.rstrip() for line in text.splitlines()))

    include('SPZ • Niantic Labs', work / 'spz/LICENSE')
    for filename in ['src/cc/load-spz.cc', 'src/emscripten/spz-bindings.cc',
                     'extensions/cc/coordinate-system-adobe.cc']:
        include('SPZ • ' + filename, work / 'spz' / filename, True)
    include('zlib 1.3.2', work / 'zlib/LICENSE')
    include('Zstandard 1.5.7 • BSD option', work / 'zstd/LICENSE')
    xxhash = (work / 'zstd/lib/common/xxhash.h').read_text().split('*/', 1)[0]
    entries.append('Zstandard xxHash\n\n' + xxhash + '*/')
    for file in ['LICENSE', 'system/lib/libc/musl/COPYRIGHT', 'system/lib/libcxx/LICENSE.TXT',
                 'system/lib/libcxxabi/LICENSE.TXT', 'system/lib/compiler-rt/LICENSE.TXT',
                 'system/lib/llvm-libc/LICENSE.TXT']:
        include('Emscripten ' + SDK + ' • ' + file, sdk / file)
    return ('\n\n'.join(entries) + '\n').encode()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archives', type=Path, help='Offline directory of spz, zlib and zstd .tar.gz files')
    parser.add_argument('--write', action='store_true', help='Replace decoder and notices after review')
    args = parser.parse_args()
    if not shutil.which('emcc') or SDK not in subprocess.check_output(['emcc', '--version'], text=True).split():
        raise SystemExit('Activate emsdk ' + SDK)
    sdk = Path(shutil.which('emcc')).resolve().parent
    with tempfile.TemporaryDirectory(prefix='grid-spz-') as folder:
        work = Path(folder)
        unpack(work, args.archives)
        outputs = {'LICENSES.txt': notices(work, sdk), 'decoder.js': compile_decoder(work)}
        for name, contents in outputs.items():
            target = DEST / name
            print(name, hashlib.sha256(contents).hexdigest())
            if args.write:
                target.write_bytes(contents)
            elif target.read_bytes() != contents:
                raise SystemExit(f'{name} differs from the checked-in build')


if __name__ == '__main__':
    main()
