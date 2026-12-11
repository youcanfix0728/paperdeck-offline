"""Package the Windows x64 runtime and offline models for the installer."""

import argparse
from hashlib import file_digest
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile


ROOT = Path(__file__).resolve().parents[1]
PYTHON = Path('translation-local/.venv')
LAYOUT_MODEL = Path('translation-local/models/pp-doclayout-v4/inference.onnx')
LAYOUT_MODEL_SHA256 = '88729081d05408c7435a0c8766dc62f03d655767cca220bae00742e7a0cdf49a'


def add(archive, source, target):
    if not source.exists():
        raise FileNotFoundError(source)
    if source.is_file():
        archive.write(source, target.as_posix())
        return
    for child in sorted(source.iterdir()):
        if child.name != '__pycache__':
            add(archive, child, target / child.name)


def build(archive, node, launcher, dependencies):
    add(archive, node, Path('node.exe'))
    add(archive, node.with_name('LICENSE'), Path('licenses/Node.js.txt'))
    add(archive, launcher, Path('Paperdeck.exe'))
    add(archive, ROOT / 'windows/ThirdParty.md', Path('licenses/ThirdParty.md'))
    add(archive, ROOT / 'windows/Apache-2.0.txt', Path('licenses/Apache-2.0.txt'))
    for name in ('server.mjs', 'launcher.mjs', 'translation-service.mjs', 'local-translation-worker.mjs', 'pdf-export.mjs', 'export-pdf.mjs',
                 'chatgpt-connection.mjs', 'package.json', 'public'):
        add(archive, ROOT / name, Path(name))
    modules = dependencies / 'node_modules'
    for module in sorted(modules.iterdir()):
        if not module.name.startswith('.') and module.name not in {'@types', 'undici-types', 'pdfjs-dist'}:
            add(archive, module, Path('node_modules') / module.name)
    for name in ('build/pdf.mjs', 'build/pdf.worker.mjs', 'legacy/build/pdf.mjs', 'legacy/build/pdf.worker.mjs', 'standard_fonts', 'cmaps', 'LICENSE'):
        relative = Path('node_modules/pdfjs-dist') / name
        add(archive, dependencies / relative, relative)
    python = Path(sys.base_prefix)
    for name in ('python.exe', 'python311.dll', 'python3.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'LICENSE.txt'):
        add(archive, python / name, PYTHON / 'Scripts' / name)
    add(archive, python / 'DLLs', PYTHON / 'DLLs')
    for package in sorted((python / 'Lib').iterdir()):
        if package.name not in {'site-packages', 'test', 'tkinter', 'idlelib', 'turtledemo', 'ensurepip', '__pycache__'}:
            add(archive, package, PYTHON / 'Lib' / package.name)
    site = PYTHON / 'Lib/site-packages'
    roots = ('ctranslate2', 'numpy', 'pypdfium2', 'yaml', 'pyyaml', '_yaml', 'sentencepiece',
             'onnxruntime', 'flatbuffers', 'packaging', 'protobuf')
    for name in ('onnxruntime', 'flatbuffers', 'packaging', 'google'):
        if not (dependencies / site / name).is_dir():
            raise FileNotFoundError(dependencies / site / name)
    for package in sorted((dependencies / site).iterdir()):
        if package.name.startswith(roots) or package.name == 'google':
            add(archive, package, site / package.name)
    for name in ('translate.py', 'model-profiles.json', 'setup_en_fr.py', 'setup_layout.py', 'scientific_literals.py', 'measurement_anchors.py', 'cohort_summary.py', 'pdf_math_layout.py', 'pdf_layout_regions.py', 'layout_reading_order.py',
                 'terminology.py', 'mesh_terms.json', 'mesh_catalog.py', 'mesh-2026.sqlite'):
        relative = Path('translation-local') / name
        add(archive, ROOT / relative, relative)

    model = Path('translation-local/models/opus-en-ko')
    add(archive, dependencies / model, model)
    add(archive, dependencies / LAYOUT_MODEL, LAYOUT_MODEL)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('node', type=Path)
    parser.add_argument('launcher', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--dependencies', type=Path, default=ROOT)
    arguments = parser.parse_args()
    if sys.version_info[:2] != (3, 11) or sys.maxsize <= 2**32:
        raise SystemExit('Use the project Windows Python 3.11 x64 virtual environment.')
    with (arguments.dependencies / LAYOUT_MODEL).open('rb') as model:
        if file_digest(model, 'sha256').hexdigest() != LAYOUT_MODEL_SHA256:
            raise SystemExit('PP-DocLayoutV4 model checksum mismatch. Use the pinned file documented in README.md.')
    with ZipFile(arguments.output, 'w', compression=ZIP_DEFLATED, compresslevel=6) as archive:
        build(archive, arguments.node, arguments.launcher, arguments.dependencies)


if __name__ == '__main__':
    main()
