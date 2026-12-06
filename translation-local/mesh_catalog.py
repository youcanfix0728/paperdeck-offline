"""Query the local MeSH descriptor catalogue; no network or model dependencies."""
from functools import lru_cache
from itertools import islice
import json
from pathlib import Path
import re
import sqlite3
import sys

CATALOG = Path(__file__).with_name('mesh-2026.sqlite')
VERSION = 'MeSH-2026-full-1'
SEPARATORS = re.compile(r'[\s‐‑–-]+')
TOKEN = re.compile(r'[^\W_]+')
MAX_WORDS = 8


def key(text):
    return SEPARATORS.sub(' ', text.casefold()).strip()


def eligible(spelling, biomedical, chemical):
    words = key(spelling).split()
    if not biomedical or not words or any(not word.isalnum() for word in words):
        return False
    if len(words) == 1:
        return chemical and len(words[0]) >= 7 and words[0].endswith(('mab', 'nib', 'statin', 'pril', 'sartan', 'olol'))
    return len(words) <= MAX_WORDS and any(len(word) >= 4 for word in words)


@lru_cache(maxsize=1)
def database():
    return sqlite3.connect(CATALOG.resolve().as_uri() + '?mode=ro&immutable=1', uri=True)


def page_forms(blocks):
    candidates = set()
    for block in blocks:
        text = block['text']
        tokens = list(TOKEN.finditer(text))
        for i, first in enumerate(tokens):
            previous = first
            for last in tokens[i:i + MAX_WORDS]:
                if last != first and not SEPARATORS.fullmatch(text[previous.end():last.start()]):
                    break
                candidates.add(key(text[first.start():last.end()]))
                previous = last
    pending = iter(sorted(candidates))
    result = []
    while batch := list(islice(pending, 400)):
        marks = ','.join('?' for _ in batch)
        result.extend(database().execute(
            f'SELECT a.key, d.heading FROM automatic a JOIN descriptors d ON d.id=a.id WHERE a.key IN ({marks})', batch))
    return result


def lookup(query):
    pattern = key(query)
    if not pattern:
        return []
    # Exact hits first, then indexed prefix matches. Never interpret user input as wildcards.
    rows = database().execute('''
        SELECT f.spelling, d.heading, d.id FROM forms f JOIN descriptors d ON d.id=f.id
        WHERE f.key >= ? AND f.key < ? ORDER BY f.key, d.id, f.spelling LIMIT 15
    ''', (pattern, pattern + chr(0x10ffff)))
    return [dict(spelling=s, heading=h, id=i) for s, h, i in rows]


if __name__ == '__main__' and sys.argv[1:] == ['--stream']:
    for line in sys.stdin.buffer:
        print(json.dumps({'hits': lookup(json.loads(line)['query'])}), flush=True)
