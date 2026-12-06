"""Prepare the official OPUS-MT en-fr checkpoint for offline INT8 inference."""

import argparse
import hashlib
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
from urllib.request import urlopen
from zipfile import ZipFile

from ctranslate2.converters import OpusMTConverter


ROOT = Path(__file__).resolve().parent
URL = 'https://object.pouta.csc.fi/OPUS-MT-models/en-fr/opus-2020-02-26.zip'
SHA256 = 'fd2431cea589bf136f11a7428f6f84ba960ce42c3e3f5009deef9e10a766d395'
SOURCE_FILES = (
    'decoder.yml', 'opus.spm32k-spm32k.transformer-align.model1.npz.best-perplexity.npz',
    'opus.spm32k-spm32k.vocab.yml', 'source.spm', 'target.spm', 'LICENSE', 'README.md',
)


def check_archive(path):
    with path.open('rb') as source:
        if hashlib.file_digest(source, 'sha256').hexdigest() != SHA256:
            raise ValueError(f'Unexpected archive checksum: {path}')


def cached_archive():
    archive = ROOT / '.cache' / 'opus-en-fr-2020-02-26.zip'
    archive.parent.mkdir(parents=True, exist_ok=True)
    if not archive.exists():
        with TemporaryDirectory(dir=archive.parent) as temporary:
            staged = Path(temporary) / archive.name
            with urlopen(URL, timeout=120) as response, staged.open('wb') as output:
                shutil.copyfileobj(response, output, length=1024 * 1024)
            check_archive(staged)
            staged.replace(archive)
    return archive


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive', type=Path, help='Use an already downloaded archive')
    parser.add_argument('--output', type=Path, default=ROOT / 'models' / 'opus-en-fr')
    args = parser.parse_args()
    output = args.output.resolve()
    if output.exists():
        raise FileExistsError(f'Choose an empty destination: {output}')
    archive = args.archive or cached_archive()
    check_archive(archive)
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as temporary:
        staging = Path(temporary)
        with ZipFile(archive) as bundle:
            for name in SOURCE_FILES:
                bundle.extract(name, staging)
        model_dir = staging / 'converted'
        OpusMTConverter(str(staging)).convert(str(model_dir), quantization='int8')
        for name in ('source.spm', 'target.spm', 'LICENSE', 'README.md'):
            shutil.copy2(staging / name, model_dir / name)
        model_dir.rename(output)
    print(output)


if __name__ == '__main__':
    main()
