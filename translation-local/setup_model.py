"""Download and convert Helsinki-NLP/opus-mt-tc-big-en-ko (CC BY 4.0)."""

import hashlib
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
from urllib.request import urlopen

from ctranslate2.converters import TransformersConverter


ROOT = Path(__file__).resolve().parent
REPOSITORY = 'Helsinki-NLP/opus-mt-tc-big-en-ko'
REVISION = 'ae8606b7b29a495f31ce679cee2007f536a3a5ce'
FILES = {
    'config.json': '5364df1626882820628dec67310bb7ca14c8938e9f2b0b7766cf4f051d188413',
    'generation_config.json': '95b6219063f279c3b0ee22a19981d1afe6f3f52c16a08453eaddadc51b0ce4ad',
    'model.safetensors': 'f7d6ccf642f1672e6b06d46bc406a3f12220b70603f6745dfbce5c097f8511c2',
    'source.spm': '3d0591e65c49541d82f48df33d7b322c3d4ee7aa0ee8747f9a7f9355dbf22c95',
    'special_tokens_map.json': '09059cedc26bc46bc09a52f05b92d4922e11917e87f3b92059bb1a63a59ab2c4',
    'target.spm': '3d2aa641a0890d8966ab8703b109895a4e522713ce99b4a0192bfacb495bc97c',
    'tokenizer_config.json': '9160c71f954e46e4616cf13501c392b8ec0c4a05b5c663a654cfa44cbbf83b3f',
    'vocab.json': '9e03014979d240f6a6d1c5dc53cd14f4841351326d345d437d48d115eff67b5f',
}


def verified(path, digest):
    if not path.is_file():
        return False
    with path.open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest() == digest


def main():
    source = ROOT / '.cache' / 'opus-source'
    source.mkdir(parents=True, exist_ok=True)
    for name, digest in FILES.items():
        target = source / name
        if not verified(target, digest):
            print(f'Downloading {name}', flush=True)
            url = f'https://huggingface.co/{REPOSITORY}/resolve/{REVISION}/{name}'
            with TemporaryDirectory(dir=source) as temporary:
                partial = Path(temporary) / name
                with urlopen(url, timeout=90) as response, partial.open('wb') as output:
                    shutil.copyfileobj(response, output, length=1024 * 1024)
                if not verified(partial, digest):
                    raise ValueError(f'Unexpected OPUS-MT checksum: {name}')
                partial.replace(target)
    destination = ROOT / 'models' / 'opus-en-ko'
    destination.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=destination.parent) as temporary:
        staging = Path(temporary) / 'converted'
        TransformersConverter(str(source), copy_files=['source.spm', 'target.spm'], load_as_float16=True).convert(
            str(staging), quantization='int8',
        )
        staging.rename(destination)


if __name__ == '__main__':
    main()
