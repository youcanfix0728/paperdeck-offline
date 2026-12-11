import { readFile, link, mkdtemp, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  options: { port: { type: 'string', default: '4173' }, start: { type: 'string' },
    end: { type: 'string' }, terms: { type: 'string' } },
  allowPositionals: true,
});
if (positionals.length !== 2 || !/^[1-9]\d{0,4}$/.test(values.port) || Number(values.port) > 65535) {
  console.error('Usage: node export-pdf.mjs input.pdf output.pdf [--port 4173] [--start 1] [--end 4] [--terms mesh|none]');
  process.exit(2);
}

const [input, output] = positionals.map(file => path.resolve(file));
const controller = new AbortController();
const cancel = () => controller.abort();
process.on('SIGINT', cancel);
try {
  const source = await stat(input);
  if (!source.isFile() || !source.size || source.size > 50 * 1024 * 1024) throw new Error('50MB 이하의 PDF를 선택하세요.');
  const { port, ...query } = values;
  const url = new URL(`http://127.0.0.1:${port}/api/export/pdf`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const response = await fetch(url, {
    method: 'POST', body: await readFile(input), signal: controller.signal,
    headers: { 'Content-Type': 'application/pdf', 'X-Paperdeck-Export': '1' },
  });
  if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'application/pdf') {
    throw new Error((await response.json().catch(() => ({}))).error || `Paperdeck HTTP ${response.status}`);
  }
  const data = Buffer.from(await response.arrayBuffer());
  if (!data.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('PDF 응답이 올바르지 않습니다.');
  const folder = await mkdtemp(path.join(path.dirname(output), '.paperdeck-'));
  try {
    const temporary = path.join(folder, 'export.pdf');
    await writeFile(temporary, data);
    controller.signal.throwIfAborted();
    await link(temporary, output); // Existing output stays intact.
  } finally {
    await rm(path.join(folder, 'export.pdf'), { force: true });
    await rmdir(folder);
  }
  console.log(response.headers.get('x-paperdeck-metrics'));
} catch (error) {
  console.error(error.code === 'EEXIST' ? '출력 파일이 이미 있습니다.' : error.message);
  process.exitCode = controller.signal.aborted ? 130 : 1;
} finally {
  process.off('SIGINT', cancel);
}

