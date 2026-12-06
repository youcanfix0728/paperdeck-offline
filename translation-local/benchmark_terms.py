"""Compare local terminology modes on pre-extracted, optionally annotated page blocks."""

import argparse
from collections import Counter
import csv
import ctypes
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from time import perf_counter

from scientific_literals import compile_terms
from terminology import Terminology, count_targets
from translate import MODEL, process_request

MODES = ('rc4', 'dictionary', 'automatic', 'hybrid')
ORIGINS = ('custom', 'dictionary', 'automatic')


def process_peak_mib():
    if sys.platform == 'win32':
        from ctypes import wintypes
        class ProcessMemory(ctypes.Structure):
            _fields_ = [('size', wintypes.DWORD), ('faults', wintypes.DWORD)] + [
                (name, ctypes.c_size_t) for name in ('peakWorkingSet', 'workingSet',
                'peakPagedPool', 'pagedPool', 'peakNonPagedPool', 'nonPagedPool', 'pagefile', 'peakPagefile')
            ]
        process = ctypes.windll.kernel32.GetCurrentProcess
        process.restype = wintypes.HANDLE
        get_memory = ctypes.windll.psapi.GetProcessMemoryInfo
        get_memory.argtypes = (wintypes.HANDLE, ctypes.POINTER(ProcessMemory), wintypes.DWORD)
        info = ProcessMemory()
        info.size = ctypes.sizeof(info)
        if not get_memory(process(), ctypes.byref(info), info.size):
            raise OSError('Unable to read peak worker memory')
        size = info.peakWorkingSet
    else:
        import resource
        size = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        if sys.platform != 'darwin':
            size *= 1024
    return round(size / 1024 ** 2, 2)


def proposals(blocks, terms, options):
    if options is None:
        matcher = compile_terms(terms)
        return ({(block['id'], hit.start(), hit.end())
                 for block in blocks for hit in matcher.finditer(block['text'])} if matcher else set())
    policy = Terminology(terms, options, blocks)
    return {(block['id'], start, end) for block in blocks
            for start, end, rule, _ in policy.matches(block['text']) if rule.action != 'ignore'}


def score_gold(page, hits, translations):
    if 'gold' not in page:
        return {}
    gold = {(term['block'], term['start'], term['end']): term['target'] for term in page['gold']}
    expected = {}
    for (block, _, _), value in gold.items():
        expected.setdefault(block, Counter())[value] += 1
    preserved = sum((counts & count_targets(translations.get(block, ''), counts)).total()
                    for block, counts in expected.items())
    true_positives = len(hits & gold.keys())
    return {'goldTerms': len(gold), 'goldPreserved': preserved, 'truePositives': true_positives,
            'precision': round(true_positives / len(hits), 4) if hits else None,
            'recall': round(true_positives / len(gold), 4) if gold else None}


def measure(pages, mode):
    rows = []
    for page in pages:
        terms = [] if mode == 'dictionary' else page.get('keepTerms', [])
        # RC.4 has no structured rules. The other modes use identical rules so comparisons
        # isolate changes to the automatic and dictionary sources.
        options = None if mode == 'rc4' else {
            'dictionary': mode in ('dictionary', 'hybrid'), 'rules': page.get('rules', []),
        }
        payload = {'blocks': page['blocks'], 'keepTerms': terms}
        if options is not None:
            payload['terminology'] = options
        start = perf_counter()
        reply = process_request(payload)
        elapsed_ms = round((perf_counter() - start) * 1000, 2)
        translated = {item['id']: item['translation'] for item in reply['translations']}
        hits = proposals(page['blocks'], terms, options)
        row = {'mode': mode, 'document': page['document'], 'page': page['page'],
               'candidateSpans': len(hits), 'translatedBlocks': len(translated),
               'skippedBlocks': len(reply['skipped']), 'termMissBlocks': len(reply.get('termMisses', [])),
               'elapsedMs': elapsed_ms, 'peakWorkerMiB': process_peak_mib(),
               **score_gold(page, hits, translated)}
        if 'terminology' in reply:
            metrics = reply['terminology']
            row['dictionaryVersion'] = metrics['dictionaryVersion']
            row['ignoredSpans'] = metrics['ignored']
            for origin in ORIGINS:
                counts = metrics['sources'][origin]
                row.update({f'{origin}_{name}': value for name, value in counts.items()})
        rows.append(row)
    return rows


def csv_results(rows, out):
    columns = list(dict.fromkeys(key for row in rows for key in row))
    writer = csv.DictWriter(out, fieldnames=columns)
    writer.writeheader()
    writer.writerows(rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifest', type=Path)
    parser.add_argument('--json', type=Path, dest='json_output')
    parser.add_argument('--csv', type=Path, dest='csv_output')
    parser.add_argument('--worker', choices=MODES, help=argparse.SUPPRESS)
    args = parser.parse_args()
    raw = args.manifest.read_bytes()
    if args.worker:
        print(json.dumps(measure(json.loads(raw), args.worker)))
        return
    rows = []
    for mode in MODES:
        run = subprocess.run([sys.executable, '-B', __file__, str(args.manifest), '--worker', mode],
                             check=True, capture_output=True)
        rows.extend(json.loads(run.stdout))
    with (MODEL / 'model.bin').open('rb') as model:
        model_sha256 = hashlib.file_digest(model, 'sha256').hexdigest()
    data = {'schemaVersion': 1, 'inputSha256': hashlib.sha256(raw).hexdigest(),
            'translationModelSha256': model_sha256, 'scope': 'pre-extracted layout blocks', 'pages': rows}
    if args.json_output is not None:
        args.json_output.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    if args.csv_output is not None:
        with args.csv_output.open('w', newline='', encoding='utf-8') as out:
            csv_results(rows, out)
    csv_results(rows, sys.stdout)


if __name__ == '__main__':
    main()
