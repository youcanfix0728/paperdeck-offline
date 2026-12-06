"""Verify the shipped names and aliases against a local copy of the NLM descriptor XML."""
import argparse
import gzip
import hashlib
import json
from pathlib import Path
import xml.etree.ElementTree as ET


def verify(path, glossary):
    entries = {entry['id']: entry for entry in glossary['terms']}
    if len(entries) != len(glossary['terms']):
        raise ValueError('Duplicate MeSH identifier')
    with path.open('rb') as file:
        compressed = file.read(2) == b'\x1f\x8b'
    opener = gzip.open if compressed else open
    with opener(path, 'rb') as file:
        if hashlib.file_digest(file, 'sha256').hexdigest() != glossary['meshRelease']['xmlSha256']:
            raise ValueError('The XML does not match the pinned NLM release')
    with opener(path, 'rb') as file:
        for _, node in ET.iterparse(file, events=('end',)):
            if node.tag != 'DescriptorRecord':
                continue
            entry = entries.pop(node.findtext('DescriptorUI'), None)
            if entry:
                names = {e.text for e in node.findall('ConceptList/Concept/TermList/Term/String')}
                if (node.findtext('DescriptorName/String') != entry['term']
                        or set(entry.get('forms', [])) - names):
                    raise ValueError(f'Heading or entry term mismatch for {entry["id"]}')
            node.clear()
    if entries:
        raise ValueError(f'Missing descriptors: {sorted(entries)}')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('xml', type=Path)
    source = parser.parse_args().xml
    glossary = json.loads(Path(__file__).with_name('mesh_terms.json').read_text(encoding='utf-8'))
    verify(source, glossary)
    print(f'{len(glossary["terms"])} MeSH descriptors and their selected entry terms verified.')
