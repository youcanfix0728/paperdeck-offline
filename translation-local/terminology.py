"""Resolve explicit, curated, and automatic terminology for one translation request."""

from collections import Counter
from dataclasses import dataclass
from functools import lru_cache
import json
from pathlib import Path
import re

from scientific_literals import literal_spans, mask_spans
from mesh_catalog import VERSION as MESH_VERSION, page_forms


LEXICON = Path(__file__).with_name('mesh_terms.json')
SEPARATORS = re.compile(r'[\s‐‑–-]+')
WORD = r'\w'
MAX_RETRY_TERMS = 8


@dataclass(frozen=True)
class Term:
    source: str
    action: str
    origin: str
    target: str = ''
    headword: str = ''
    open_ending: bool = False
    korean_reading: str = ''

    @property
    def key(self):
        return ' '.join(SEPARATORS.split((self.headword or self.source).casefold()))

    def pattern(self):
        expression = r'[\s‐‑–-]+'.join(map(re.escape, SEPARATORS.split(self.source)))
        # Short all-caps inputs may be identifiers even when lower-case spellings are ordinary words.
        acronym = self.source.isascii() and self.source.isalnum() and self.source.isupper() and len(self.source) <= 6
        return re.compile(rf'(?<!{WORD}){expression}(?!{WORD})', 0 if acronym else re.I)


@lru_cache(maxsize=1)
def dictionary():
    record = json.loads(LEXICON.read_text(encoding='utf-8'))
    terms = [Term(form, 'keep', 'dictionary', headword=entry['term'],
                  open_ending=entry.get('openEnding', False) or form in entry.get('openEndingForms', []),
                  korean_reading=entry.get('koreanReadings', {}).get(form, ''))
             for entry in [*record['terms'], *record['readingTerms']]
             for form in [entry['term'], *entry.get('forms', [])]]
    return record['version'], terms


class Terminology:
    def __init__(self, automatic, options, blocks=()):
        custom = [Term(rule['source'], rule['action'], 'custom', rule.get('target', ''))
                  for rule in options.get('rules', [])]
        full = options.get('fullMesh', False)
        version, curated = dictionary() if options.get('dictionary') or full else (None, [])
        if full:
            curated = [*curated, *(Term(form, 'keep', 'dictionary', headword=heading)
                                   for form, heading in page_forms(blocks))]
            version = f'{version}+{MESH_VERSION}'
        self.dictionary_version = version
        self.rules = [(rule, rule.pattern()) for tier in (custom, curated,
                      [Term(term, 'keep', 'automatic') for term in automatic])
                      for rule in sorted(tier, key=lambda rule: -len(rule.source))]

    def matches(self, text):
        selected = []
        for rule, pattern in self.rules:
            for hit in pattern.finditer(text):
                if any(hit.start() < end and start < hit.end() for start, end, _, _ in selected):
                    continue
                selected.append((hit.start(), hit.end(), rule, hit.group()))
        return tuple(sorted(selected))

    def targets(self, text):
        return [(rule, rule.target or original) for _, _, rule, original in self.matches(text)
                if rule.action != 'ignore']

    def sub(self, replacement, text):
        """Hide selected terms before checking for verbatim English prose."""
        for start, end, rule, _ in reversed(self.matches(text)):
            if rule.action != 'ignore':
                text = text[:start] + replacement + text[end:]
        return text

    def mask(self, text):
        spans = literal_spans(text)
        term_starts = set()
        for start, end, rule, original in self.matches(text):
            if rule.action == 'ignore' or any(start < right and left < end for left, right, _ in spans):
                continue
            spans.append((start, end, rule.target or original))
            term_starts.add(start)
        spans.sort()
        masked, values = mask_spans(text, spans)
        deferred = {index: values[index] for index, span in enumerate(spans) if span[0] in term_starts}
        return masked, values, deferred

    def satisfied(self, source, translation):
        expected = Counter(value for _, value in self.targets(source))
        return count_targets(translation, expected) == expected

    def restore_single_reading(self, targets, translation):
        """Reuse a validated Korean sentence if one retained term has one unambiguous spelling."""
        if not translation or len(targets) != 1:
            return translation
        rule, spelling = targets[0]
        if not rule.korean_reading or spelling in translation:
            return translation
        phrase = r'\s*'.join(map(re.escape, rule.korean_reading.split()))
        pattern = rf'(?<!\w){phrase}(?=(?:은|는|이|가|을|를|의|과|와|에서|으로|로|에)?(?!\w))'
        hits = list(re.finditer(pattern, translation))
        if len(hits) != 1:
            return translation
        start, end = hits[0].span()
        return translation[:start] + spelling + translation[end:]

    def adjust_particles(self, source, translation):
        # Only correct standalone particles for verified Korean readings of retained English.
        open_terms = {value for rule, value in self.targets(source) if rule.open_ending}
        if not open_terms:
            return translation
        alternatives = '|'.join(map(re.escape, sorted(open_terms, key=len, reverse=True)))
        pattern = rf'(?<![A-Za-z0-9_])({alternatives})(은|이|을|과|으로)(?!\w)'
        particles = {'은': '는', '이': '가', '을': '를', '과': '와', '으로': '로'}
        return re.sub(pattern, lambda hit: hit[1] + particles[hit[2]], translation)

    def stats(self, blocks, translations):
        counts = {origin: {'matched': 0, 'preserved': 0, 'unique': 0}
                  for origin in ('custom', 'dictionary', 'automatic')}
        unique = {origin: set() for origin in counts}
        translated = {item['id']: item['translation'] for item in translations}
        ignored = 0
        for block in blocks:
            matches = self.matches(block['text'])
            available = count_targets(translated.get(block['id'], ''),
                                      [rule.target or original for _, _, rule, original in matches if rule.action != 'ignore'])
            for _, _, rule, original in matches:
                if rule.action == 'ignore':
                    ignored += 1
                    continue
                counts[rule.origin]['matched'] += 1
                unique[rule.origin].add(rule.key)
                target = rule.target or original
                if available[target]:
                    available[target] -= 1
                    counts[rule.origin]['preserved'] += 1
        for origin, keys in unique.items():
            counts[origin]['unique'] = len(keys)
        return {'dictionaryVersion': self.dictionary_version, 'sources': counts, 'ignored': ignored}


def count_targets(text, targets):
    # Match whole compounds once, including when followed by a Korean particle.
    ordered = sorted(set(targets), key=lambda target: (-len(target), target))
    if not text or not ordered:
        return Counter()
    alternatives = '|'.join(map(re.escape, ordered))
    return Counter(re.findall(r'(?<![A-Za-z0-9_])(?:' + alternatives + r')(?![A-Za-z0-9_])', text))
