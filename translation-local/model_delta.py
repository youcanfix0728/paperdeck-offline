"""Local experimental CT2 model packs. Preserve exact bytes and never modify the base.
Only use trusted models/packs. SHA-256 verifies identity, not the publisher.
"""
import argparse
import hashlib
from pathlib import Path
import struct
import tempfile
import zlib

import numpy as np

BLOCK = 256 * 1024
MAGIC = b"PDDELTA1"
HEADER = struct.Struct("<8sQ32s32s32sI")
ENTRY = struct.Struct("<II")
SIDECARS = ("config.json", "shared_vocabulary.json", "source.spm", "target.spm")


def auxiliary(folder):
    files = {k:(folder/k).read_bytes() for k in SIDECARS}
    digest = hashlib.sha256()
    for data in files.values():
        digest.update(hashlib.sha256(data).digest())
    return files, digest.digest()


def encode(block):
    # Deltas near zero benefit from pure Huffman coding. Repeated ranges
    # (including zero padding) can be cheaper with full DEFLATE.
    h = zlib.compressobj(6, zlib.DEFLATED, 15, 8, zlib.Z_HUFFMAN_ONLY)
    return min(zlib.compress(block, 6), h.compress(block) + h.flush(), key=len)


def build(base, target, output):
    """Create a new pack. Exact byte offsets must correspond across both versions."""
    if auxiliary(base)[1] != auxiliary(target)[1]:
        raise ValueError("The tokenizer, vocabulary or configuration changed")
    a, b = base / "model.bin", target / "model.bin"
    length = a.stat().st_size
    if not length or length != b.stat().st_size:
        raise ValueError("Expected two same-sized non-empty model files")
    src_hash, dst_hash = hashlib.sha256(), hashlib.sha256()
    meta = auxiliary(base)[1]
    with a.open("rb") as src, b.open("rb") as dst, output.open("xb") as out:
        out.write(bytes(HEADER.size))
        count = 0
        for i in range(0, length, BLOCK):
            x, y = src.read(BLOCK), dst.read(BLOCK)
            if len(x) != min(BLOCK, length-i) or len(x) != len(y):
                raise ValueError("Short read")
            src_hash.update(x)
            dst_hash.update(y)
            if x == y:
                continue
            delta = np.subtract(np.frombuffer(y, np.uint8), np.frombuffer(x, np.uint8))
            packed = encode(delta)
            out.write(ENTRY.pack(i // BLOCK, len(packed)))
            out.write(packed)
            count += 1
        out.seek(0)
        out.write(HEADER.pack(MAGIC, length, src_hash.digest(), dst_hash.digest(), meta, count))
    return count


def _read(stream, length):
    data = stream.read(length)
    if len(data) != length:
        raise ValueError("Truncated delta")
    return data


def _rebuild(base, patch, expected_sha256):
    files, meta = auxiliary(base)
    model = base / "model.bin"
    with patch.open("rb") as stream:
        magic, length, src_id, dst_id, aux_id, count = HEADER.unpack(_read(stream, HEADER.size))
        if magic != MAGIC or not length or count > (length + BLOCK - 1) // BLOCK:
            raise ValueError("Invalid delta header")
        if expected_sha256 is not None and dst_id.hex() != expected_sha256.lower():
            raise ValueError("Unexpected target")
        if length != model.stat().st_size or aux_id != meta:
            raise ValueError("Incompatible base model or tokenizer")
        buf = bytearray(length)
        with model.open("rb") as src:
            if src.readinto(buf) != length or hashlib.sha256(buf).digest() != src_id:
                raise ValueError("Incorrect base model hash")
        previous = -1
        for _ in range(count):
            index, compressed = ENTRY.unpack(_read(stream, ENTRY.size))
            start = index * BLOCK
            if index <= previous or start >= length or not 0 < compressed <= BLOCK + 2048:
                raise ValueError("Invalid block order or size")
            previous = index
            n = min(BLOCK, length-start)
            decoder = zlib.decompressobj()
            try:
                diff = decoder.decompress(_read(stream, compressed), n+1)
            except zlib.error as error:
                raise ValueError("Corrupt block") from error
            if len(diff) != n or not decoder.eof or decoder.unused_data or decoder.unconsumed_tail:
                raise ValueError("Corrupt block length")
            region = np.frombuffer(buf, np.uint8, count=n, offset=start)
            region += np.frombuffer(diff, np.uint8)
        if stream.read(1) or hashlib.sha256(buf).digest() != dst_id:
            raise ValueError("Unexpected trailing data or restored model hash")
    files["model.bin"] = buf
    return files


def restore(base, patch, expected_sha256=None):
    """Return a CT2 files mapping. No expanded target is written to disk."""
    files = _rebuild(base, patch, expected_sha256)
    files["model.bin"] = bytes(files["model.bin"])
    return files


def translator(base, patch, expected_sha256=None, *, temporary_disk=False, **kwargs):
    """CPU pilot. With temporary_disk, create a fresh translator on every reload."""
    import ctranslate2
    if not temporary_disk:
        return ctranslate2.Translator(str(patch), files=restore(base, patch, expected_sha256), **kwargs)
    with tempfile.TemporaryDirectory(prefix="paperdeck-ct2-") as tmp:
        files = _rebuild(base, patch, expected_sha256)
        for name in files:
            (Path(tmp) / name).write_bytes(files[name])
        del files
        return ctranslate2.Translator(tmp, **kwargs)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("pack", "verify"))
    parser.add_argument("base", type=Path)
    parser.add_argument("patch", type=Path)
    parser.add_argument("--target", type=Path)
    args = parser.parse_args()
    if args.mode == "pack":
        if not args.target:
            parser.error("pack requires --target")
        print("Changed blocks:", build(args.base, args.target, args.patch))
    files = restore(args.base, args.patch)
    if args.target:
        for key, value in files.items():
            with (args.target / key).open("rb") as f:
                if hashlib.file_digest(f, "sha256").digest() != hashlib.sha256(value).digest():
                    raise ValueError("Unexpected reconstructed file: " + key)
    print("Verified model SHA-256:", hashlib.sha256(files['model.bin']).hexdigest())
    print("Delta bytes:", args.patch.stat().st_size)
