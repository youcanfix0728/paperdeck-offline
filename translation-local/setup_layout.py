"""Prepare and check the pinned PP-DocLayoutV4 ONNX model."""

import argparse
import hashlib
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent
URL = ('https://huggingface.co/PaddlePaddle/PP-DocLayoutV4_onnx/'
       'resolve/70eac53301e3c064b848e7c9ec89b30a6f8d65ff/inference.onnx')
SHA256 = '88729081d05408c7435a0c8766dc62f03d655767cca220bae00742e7a0cdf49a'


def verified(path):
    if not path.is_file():
        return False
    with path.open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest() == SHA256


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--offline', action='store_true', help='Verify a cached file without using the network')
    parser.add_argument('--source', type=Path, help='Use a previously downloaded ONNX file')
    parser.add_argument('--output', type=Path, default=ROOT / 'models' / 'pp-doclayout-v4' / 'inference.onnx')
    args = parser.parse_args()
    destination = args.output
    if verified(destination):
        print(f'Verified {destination}')
        return
    if args.offline and args.source is None:
        raise SystemExit(f'PP-DocLayoutV4 is missing or has the wrong checksum: {destination}')
    destination.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=destination.parent) as temporary:
        staged = Path(temporary) / destination.name
        source = args.source.open('rb') if args.source else urlopen(URL, timeout=120)
        with source, staged.open('wb') as output:
            shutil.copyfileobj(source, output, length=1024 * 1024)
        if not verified(staged):
            raise SystemExit('PP-DocLayoutV4 does not match the pinned checksum.')
        staged.replace(destination)
    print(f'Verified {destination}')


if __name__ == '__main__':
    main()
