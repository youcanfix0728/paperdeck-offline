"""Build the full offline descriptor index from the pinned NLM English XML."""
import argparse
import gzip
import hashlib
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import xml.etree.ElementTree as ET

from mesh_catalog import CATALOG, eligible, key


def build(source, target):
    release = json.loads(Path(__file__).with_name('mesh_terms.json').read_text('utf-8'))['meshRelease']
    with source.open('rb') as stream:
        opener = gzip.open if stream.read(2) == b'\x1f\x8b' else open
    with opener(source, 'rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != release['xmlSha256']:
            raise ValueError('Unexpected MeSH XML checksum')
    with TemporaryDirectory(dir=target.parent) as tmp:
        staged = Path(tmp) / 'catalog.sqlite'
        db = sqlite3.connect(staged)
        try:
            db.executescript('''
                CREATE TABLE descriptors(id TEXT PRIMARY KEY, heading TEXT NOT NULL) WITHOUT ROWID;
                CREATE TABLE forms(key TEXT, id TEXT, spelling TEXT, allowed INTEGER NOT NULL,
                                   PRIMARY KEY(key,id,spelling)) WITHOUT ROWID;
                CREATE TABLE automatic(key TEXT PRIMARY KEY, id TEXT NOT NULL) WITHOUT ROWID;
            ''')
            with opener(source, 'rb') as stream:
                for _, node in ET.iterparse(stream, events=('end',)):
                    if node.tag != 'DescriptorRecord':
                        continue
                    uid, heading = node.findtext('DescriptorUI'), node.findtext('DescriptorName/String')
                    trees = {t.text[0] for t in node.findall('TreeNumberList/TreeNumber')}
                    forms = {heading, *(s.text for s in node.findall('ConceptList/Concept/TermList/Term/String'))}
                    db.execute('INSERT INTO descriptors VALUES (?,?)', (uid, heading))
                    db.executemany('INSERT INTO forms VALUES (?,?,?,?)', (
                        (key(s), uid, s, eligible(s, bool(trees & set('ABCDEG')), 'D' in trees))
                        for s in sorted(forms)))
                    node.clear()
            db.execute('''INSERT INTO automatic SELECT key, min(id) FROM forms GROUP BY key
                          HAVING min(id)=max(id) AND max(allowed)=1''')
            db.commit()
            db.execute('VACUUM')
        finally:
            db.close()
        staged.replace(target)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('--output', type=Path, default=CATALOG)
    args = parser.parse_args()
    build(args.source, args.output)
