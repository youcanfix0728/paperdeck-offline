import tempfile
from pathlib import Path
import unittest
import hashlib
import random
from model_delta import BLOCK, HEADER, ENTRY, SIDECARS, build, restore


class TestPacks(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.a, self.b, self.patch = root/"a", root/"b", root/"test.pdelta"
        self.x = bytes(2*BLOCK+19)
        self.y = bytes([255, 1, 127]) + self.x[3:-1] + bytes([128])
        for path,data in ((self.a,self.x),(self.b,self.y)):
            path.mkdir()
            (path/"model.bin").write_bytes(data)
            for k in SIDECARS:
                (path/k).write_bytes(k.encode())

    def pack(self):
        return build(self.a,self.b,self.patch)

    def apply(self):
        return restore(self.a,self.patch)["model.bin"]

    def test_round_trip_and_untouched_base(self):
        self.assertEqual(self.pack(),2)
        self.assertEqual(self.apply(),self.y)
        self.assertEqual((self.a/"model.bin").read_bytes(),self.x)
        self.assertRaises(FileExistsError,self.pack)

    def test_random_dense_changes_and_wraparound(self):
        rng = random.Random(1)
        for folder in (self.a,self.b):
            (folder/'model.bin').write_bytes(rng.randbytes(BLOCK*2))
        self.pack()
        self.assertEqual(self.apply(),(self.b/'model.bin').read_bytes())

    def test_identity(self):
        self.assertEqual(build(self.a,self.a,self.patch),0)
        self.assertEqual(self.apply(),self.x)
        self.assertEqual(self.patch.stat().st_size,HEADER.size)

    def test_size_and_tokenizer_mismatch(self):
        (self.b/'model.bin').write_bytes(b'different')
        self.assertRaises(ValueError,self.pack)
        (self.b/'model.bin').write_bytes(self.y)
        (self.b/'source.spm').write_bytes(b'wrong')
        self.assertRaises(ValueError,self.pack)

    def test_wrong_base(self):
        self.pack()
        self.assertRaises(ValueError,restore,self.b,self.patch)
        (self.a/'target.spm').write_bytes(b'wrong')
        self.assertRaises(ValueError,self.apply)

    def test_unexpected_target(self):
        self.pack()
        self.assertRaises(ValueError,restore,self.a,self.patch,hashlib.sha256(self.x).hexdigest())

    def test_corrupt_patch(self):
        self.pack()
        orig = self.patch.read_bytes()
        for data in (orig[:-1], orig+b'x', b'bad', bytes([0])+orig[1:], orig[:-1]+bytes([orig[-1]^1])):
            self.patch.write_bytes(data)
            self.assertRaises(ValueError,self.apply)

    def test_duplicate_block_rejected(self):
        self.pack()
        data = bytearray(self.patch.read_bytes())
        _,n = ENTRY.unpack_from(data,HEADER.size)
        second = HEADER.size + ENTRY.size + n
        data[second:second+4] = bytes(4)
        self.patch.write_bytes(data)
        self.assertRaises(ValueError,self.apply)


if __name__ == "__main__":
    unittest.main()
