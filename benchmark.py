"""Measure the full local PDF translation/export path on selected pages."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import csv
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
from urllib.error import URLError
from urllib.request import ProxyHandler, Request, build_opener

import psutil


ROOT = Path(__file__).resolve().parent
HTTP = build_opener(ProxyHandler({}))


@contextmanager
def running_server(runtime):
    env = dict(os.environ, PORT='0', LLM_API_KEY='', OPENAI_API_KEY='', PAPERDECK_TRANSLATION_PAIR='en-ko')
    bundled_node = runtime.resolve() / 'node.exe'
    node = str(bundled_node) if bundled_node.is_file() else 'node'
    with tempfile.TemporaryFile(mode='w+b') as log:
        process = subprocess.Popen([node, 'server.mjs'], cwd=runtime, env=env, stdout=log, stderr=log)
        try:
            for _ in range(150):
                log.seek(0)
                match = re.search(rb'http://localhost:(\d+)', log.read())
                if match:
                    origin = 'http://127.0.0.1:' + match[1].decode()
                    try:
                        with HTTP.open(origin + '/api/health', timeout=1):
                            break
                    except URLError:
                        pass
                if process.poll() is not None:
                    raise RuntimeError('Paperdeck exited during startup.')
                time.sleep(.1)
            else:
                raise RuntimeError('Paperdeck did not start within 15 seconds.')
            yield origin, psutil.Process(process.pid)
        finally:
            try:
                children = psutil.Process(process.pid).children(recursive=True)
            except psutil.NoSuchProcess:
                children = []
            for child in children:
                try:
                    child.terminate()
                except psutil.NoSuchProcess:
                    pass
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=10)


def request_export(origin, pdf, number):
    url = origin + f'/api/export/pdf?start={number}&end={number}'
    headers = {'Content-Type': 'application/pdf', 'X-Paperdeck-Export': '1'}
    with HTTP.open(Request(url, data=pdf, headers=headers), timeout=150) as response:
        return response.read(), json.loads(response.headers['X-Paperdeck-Metrics'])


def working_mib(process):
    total = 0
    for member in [process, *process.children(recursive=True)]:
        try:
            total += member.memory_info().rss
        except psutil.NoSuchProcess:
            continue
    return total / 1024**2


def measure(origin, process, pdf, page, executor):
    start = time.perf_counter()
    peak = working_mib(process)
    task = executor.submit(request_export, origin, pdf, page)
    while not task.done():
        peak = max(peak, working_mib(process))
        time.sleep(.05)
    data, stats = task.result()
    measured = stats['termMatches']
    return {'page': page, 'seconds': round(time.perf_counter() - start, 3),
            'peak_tree_rss_mib': round(max(peak, working_mib(process)), 2),
            'translated_blocks': stats['translated'], 'unresolved_blocks': stats['unresolved'],
            'terms_matched': measured, 'terms_preserved': stats['termPreserved'],
            'term_preservation_pct': round(100 * stats['termPreserved'] / measured, 1) if measured else None,
            'pdf_bytes': len(data)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('pdf', type=Path)
    parser.add_argument('--runtime', type=Path, default=ROOT)
    parser.add_argument('--pages', type=int, nargs='+', default=[1])
    parser.add_argument('--json', type=Path)
    parser.add_argument('--csv', type=Path)
    args = parser.parse_args()
    with running_server(args.runtime) as (origin, process), ThreadPoolExecutor(max_workers=1) as executor:
        pdf = args.pdf.read_bytes()
        rows = [measure(origin, process, pdf, page, executor) for page in args.pages]
    if args.json:
        args.json.write_text(json.dumps(rows, indent=2) + '\n', encoding='utf-8')
    if args.csv:
        with args.csv.open('w', encoding='utf-8', newline='') as file:
            table = csv.DictWriter(file, fieldnames=rows[0])
            table.writeheader()
            table.writerows(rows)
    print('page | s | peak RSS (MiB) | translated | unresolved | terms preserved')
    for row in rows:
        print(f'{row["page"]:>4} | {row["seconds"]:>7.3f} | {row["peak_tree_rss_mib"]:>14.2f} | '
              f'{row["translated_blocks"]:>10} | {row["unresolved_blocks"]:>10} | '
              f'{row["terms_preserved"]}/{row["terms_matched"]}')


if __name__ == '__main__':
    main()
