import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { exportTranslatedPdf } from '../pdf-export.mjs';

test('PDF export keeps a terminal formula and its unit after the translated quantity', async () => {
  const document = await PDFDocument.create();
  const page = document.addPage([420, 550]);
  const font = await document.embedFont(StandardFonts.Helvetica);
  page.drawText('The measured duration', { x: 35, y: 290, size: 12, font });
  page.drawText('= 27', { x: 168, y: 290, size: 12, font });
  page.drawText('min', { x: 201, y: 290, size: 12, font });
  page.drawText('The following relation was tested.', { x: 35, y: 240, size: 12, font });
  const req = [];
  const { data, stats } = await exportTranslatedPdf(await document.save(), {
    start: 1, end: 1, target: 'ko', keepTerms: false, signal: new AbortController().signal,
    detectLayout: async () => ({ regions: [
      { role: 'text', score: .99, box: [.05,.44,.90,.50] },
      { role: 'inline_formula', score: .99, box: [167/420,248/550,195/420,264/550] },
    ] }),
    translate: async ({blocks, includeDrafts}) => {
      assert.equal(includeDrafts, true);
      req.push(...blocks);
      return { translations: blocks.map(({id,text}) =>
        ({ id, translation: text.startsWith('The following') ? '관계: w ∈ N(v), 3 ≤ n < 9, 2 ≥ m > 1, n ≠ m, I~II, 3–12' : '측정 시간' })),
        partial: blocks.filter(({text}) => text.startsWith('The measured')).map(({id}) => id), skipped: [] };
    },
  });
  assert.ok(req.some(row => row.text === 'The measured duration'));
  assert.equal(stats.missingGlyphs, 0);
  assert.equal(stats.review, 1);
  assert.equal(stats.unresolved, 0);
  const out = await PDFDocument.load(data);
  assert.equal(out.getPageCount(), 2);
  assert.equal(out.getPage(1).node.Resources().lookup(PDFName.of('XObject')).keys().length, 1);
  const standardFontDataUrl = fileURLToPath(new URL('../node_modules/pdfjs-dist/standard_fonts/', import.meta.url)).replaceAll('\\', '/');
  const task = pdfjs.getDocument({ data, useSystemFonts: false, standardFontDataUrl });
  try {
    const text = await (await (await task.promise).getPage(2)).getTextContent();
    const joined = text.items.map(item => item.str).join(' ');
    assert.match(joined, /\?\s*추가 확인/u);
    assert.match(joined, /측정\s*시간\s*min/u);
    assert.match(joined, /관계\s*:\s*w\s*∈\s*N\(v\)/u);
    assert.match(joined.replace(/\s+/gu, ''), /3≤n<9,2≥m>1,n≠m/u);
    assert.match(joined.replace(/\s+/gu, ''), /I~II,3–12/u);
    assert.doesNotMatch(joined, /PXM\d{4}/u);
  } finally {
    await task.destroy();
  }
});
