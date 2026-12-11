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
    output_forms: tuple = ()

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
                  korean_reading=entry.get('koreanReadings', {}).get(form, ''),
                  output_forms=tuple(entry.get('paperdeckOutputForms', ())))
             for entry in [*record['terms'], *record['readingTerms']]
             for form in [entry['term'], *entry.get('forms', [])]]
    return record['version'], terms


class Terminology:
    def __init__(self, automatic, options, blocks=()):
        # An explicit mapping can use the bundled readings of its exact source
        # even when the reader does not enable any unrelated dictionary terms.
        rules = options.get('rules', [])
        forms = {r.source.casefold():r for r in dictionary()[1] if r.output_forms or r.korean_reading} if rules else {}
        custom = []
        for rule in rules:
            known = forms.get(rule['source'].casefold())
            custom.append(Term(rule['source'],rule['action'],'custom',rule.get('target',''),
                               korean_reading=known.korean_reading if known else '',
                               output_forms=known.output_forms if known else ()))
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

    def exact_fragment(self, text):
        # A whole clause can occasionally be just a named quantity, e.g. the
        # two words before a page break. Do not let a model invent a predicate.
        matches = self.matches(text)
        if len(matches) != 1:return None
        start,end,rule,spelling=matches[0]
        if rule.action=='ignore' or text[:start].strip() or not re.fullmatch(r'[\s.,;:!?]*',text[end:]):
            return None
        return (rule.target or spelling) + text[end:].rstrip()

    def sub(self, replacement, text):
        """Hide selected terms before checking for verbatim English prose."""
        for start, end, rule, _ in reversed(self.matches(text)):
            if rule.action != 'ignore':
                text = text[:start] + replacement + text[end:]
        return text

    def mask(self, text, terms_only=False):
        scientific = literal_spans(text)
        spans = [] if terms_only else scientific.copy()
        term_starts = set()
        for start, end, rule, original in self.matches(text):
            if rule.action == 'ignore' or any(start < right and left < end for left, right, _ in scientific):
                continue
            spans.append((start, end, rule.target or original))
            term_starts.add(start)
        spans.sort()
        masked, values = mask_spans(text, spans)
        deferred = {index: values[index] for index, span in enumerate(spans) if span[0] in term_starts}
        return masked, values, deferred

    def project_readings(self, source, original, witness, reading_for):
        """Edit only supported noun spans in an already accepted translation.

        The second decoding is used for location evidence, never as replacement
        prose. Ambiguous positions, numbers and unverified glosses stay intact.
        """
        if not original or not witness or original == witness:
            return original
        targets = self.targets(source)
        expected = Counter(value for _,value in targets)
        present = count_targets(original, expected)
        anchored = count_targets(witness, expected)
        known = {}
        for rule,value in targets:
            if rule.action != 'keep' or not re.fullmatch(r'[A-Za-z]+(?:[- ][A-Za-z]+){1,5}', value):
                continue
            gloss = rule.korean_reading or reading_for(value)
            if gloss and re.fullmatch(r'[가-힣]+(?: [가-힣]+)*', gloss):
                known[value] = gloss.replace(' ','')
        homonyms = Counter(known.values())
        patches = []
        # Claim longer noun phrases before testing their contained words.
        for value, gloss in sorted(known.items(), key=lambda item:-len(item[1])):
            if expected[value] != 1 or present[value] or anchored[value] != 1 or homonyms[gloss] != 1:continue
            particle = r'(?:에서(?:는|도)?|에게|에는|으로|처럼|보다|까지|은|는|이|가|을|를|과|와|의|에|로|도|만)'
            head = re.compile(r'(?<!\w)'+r'\s*'.join(gloss)+rf'(?=(?:{particle})?(?!\w))')
            candidates=[m for m in head.finditer(original) if not any(m.start()<b and a<m.end() for a,b,_ in patches)]
            pos = re.search(r'(?<![A-Za-z0-9_])'+re.escape(value)+r'(?![A-Za-z0-9_])',witness)
            if not candidates or not pos:continue
            if candidates:
                # The same Korean noun can occur inside several unselected
                # modifiers. Demand matching context on both sides of one hit.
                def sides(text,m):
                    left=re.sub(r'\s+','',text[:m.start()])[-12:]
                    right=re.sub(rf'^{particle}(?!\w)','',text[m.end():])
                    return left,re.sub(r'\s+','',right)[:12]
                left,right=sides(witness,pos)
                def localized(m):
                    a,b=sides(original,m)
                    if len(candidates)==1:
                        return ((not left and not a) or (not right and not b) or
                                (len(left)>=2 and re.search(r'[가-힣0-9]',left[-2:]) and a.endswith(left[-2:])) or
                                (len(right)>=2 and re.search(r'[가-힣0-9]',right[:2]) and b.startswith(right[:2])))
                    return any(len(left)>=l and len(right)>=r and a.endswith(left[-l:]) and b.startswith(right[:r])
                               for l,r in ((4,2),(2,4)))
                candidates=[m for m in candidates if localized(m)]
            if len(candidates)==1:
                hit=candidates[0];patches.append((hit.start(),hit.end(),value))
        result=original
        for a,b,value in sorted(patches,reverse=True):
            result=result[:a]+value+result[b:]
        return result

    def satisfied(self, source, translation):
        expected = Counter(value for _, value in self.targets(source))
        return count_targets(translation, expected) == expected

    def restore_known_readings(self, source, translation):
        """Restore registered equivalents in situ. All other text remains verbatim."""
        if not translation:return translation
        matches=self.matches(source)
        targets=self.targets(source)
        wanted=Counter(value for _,value in targets)
        have=count_targets(translation,wanted)
        forms={}
        for rule,value in targets:
            for form in (*rule.output_forms,rule.korean_reading):
                if form:forms.setdefault(''.join(form.split()),set()).add(value)
        patches=[]
        for rule,value in sorted(targets,key=lambda x:-len(x[1])):
            need=wanted[value]-have[value]
            if need<=0 or any(v==value for _,_,v in patches):continue
            known=[f for f,owners in forms.items() if owners=={value}]
            if not known:continue
            # Another English compound with the same head could have produced
            # the same Korean noun. Do not infer an alignment for that case.
            tail=re.search(r'[a-z]{4,}$',rule.source,re.I)
            if tail:
                name=tail[0].lower()
                stem=name[:-1] if name.endswith('s') and not name.endswith(('ss','is','us')) else name
                head=re.compile(r'(?<!\w)'+re.escape(stem)+r's?(?!\w)',re.I)
                if any(not any(a<=h.start() and h.end()<=b and r.action!='ignore' and (r.target or spelling)==value
                               for a,b,r,spelling in matches) for h in head.finditer(source)):continue
            alternatives='|'.join(r'\s*'.join(map(re.escape,f)) for f in sorted(known,key=len,reverse=True))
            patt=rf'(?<!\w)(?:{alternatives})(?=(?:에서(?:는|도)?|으로|로|에는|에게|은|는|이|가|을|를|의|과|와|에|도|만)?(?!\w))'
            hits=[h for h in re.finditer(patt,translation) if h[0]!=value and
                  not any(h.start()<b and a<h.end() for a,b,_ in patches)]
            if len(hits)==need:patches.extend((h.start(),h.end(),value) for h in hits)
        result=translation
        for a,b,v in sorted(patches,reverse=True):result=result[:a]+v+result[b:]
        return result

    def adjust_particles(self, source, translation):
        # The final consonant of an explicitly mapped Hangul target is known.
        # Never guess a reading for an unannotated English name or alter a verb
        # beginning with a particle-like syllable (e.g. 이었다).
        endings = {}
        for rule, value in self.targets(source):
            if rule.open_ending:
                endings[value] = 0
            elif rule.action == 'force_map' and '가' <= value[-1] <= '힣':
                endings[value] = (ord(value[-1]) - ord('가')) % 28
        if not endings:
            return translation
        alternatives = '|'.join(map(re.escape, sorted(endings, key=len, reverse=True)))
        pattern = rf'(?<!\w)({alternatives})(으로|로|은|는|이|가|을|를|과|와)(?!\w)'
        pairs = [('은','는'), ('이','가'), ('을','를'), ('과','와'), ('으로','로')]
        def correct(hit):
            term, particle = hit.groups()
            final = endings[term]
            closed, opened = next(p for p in pairs if particle in p)
            return term + (closed if final and not (closed == '으로' and final == 8) else opened)
        return re.sub(pattern, correct, translation)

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
