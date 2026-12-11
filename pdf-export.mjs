import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument, PDFName, StandardFonts, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { layoutForTranslation } from './public/pdf-protection.js';
import { continuationBlocks, pageContinuation } from './public/page-continuation.js';
import { academicProse } from './public/translation-overlay.js';
import { rankPaperTerms, pageDefinitionTerms, cleanPaperTerms } from './public/paper-terms.js';
import { translationBatches, validateTranslationResponse } from './public/translation-batch.js';

const fontFile = new URL('./public/fonts/pretendard/Pretendard-Regular.ttf', import.meta.url);
const fonts = fileURLToPath(new URL('./node_modules/pdfjs-dist/standard_fonts/', import.meta.url)).replaceAll('\\', '/');
const cmaps = fileURLToPath(new URL('./node_modules/pdfjs-dist/cmaps/', import.meta.url)).replaceAll('\\', '/');
const ink = rgb(.12, .2, .18);
const green = rgb(.08, .34, .26);

export class ExportInputError extends Error {
  name = 'ExportInputError';
}

async function renderPage(page, viewport, width, height, signal) {
  signal.throwIfAborted();
  const source = createCanvas(width, height);
  const task = page.render({ canvas: source, canvasContext: source.getContext('2d'), viewport,
    transform: [width / viewport.width, 0, 0, height / viewport.height, 0, 0] });
  const abort = () => task.cancel();
  signal.addEventListener('abort', abort, { once: true });
  try {
    await task.promise;
  } finally {
    signal.removeEventListener('abort', abort);
  }
  signal.throwIfAborted();
  return source;
}

async function pageLayout(page, detectLayout, signal) {
  const viewport = page.getViewport({ scale: 1 });
  const [content, operators] = await Promise.all([page.getTextContent(), page.getOperatorList()]);
  const source = await renderPage(page, viewport, 800, 800, signal);
  const raster = Buffer.from(source.getContext('2d').getImageData(0, 0, 800, 800).data).toString('base64');
  const { regions } = await detectLayout({ rgba: raster }, signal);
  return layoutForTranslation(page, viewport, content, operators, pdfjs, regions, true);
}

async function embedFormulas(output, page, formulas, blocks, signal) {
  const images = new Map();
  const ids = new Set(blocks.flatMap(block => (block.translation || block.text).match(/PXM\d{4}(?!\d)/g) || [])
    .filter(id => formulas.has(id)));
  if (!ids.size) return images;
  const vp = page.getViewport({ scale: 1 });
  const scale = Math.min(3, 3200 / Math.max(vp.width, vp.height));
  const raster = await renderPage(page, vp, Math.ceil(vp.width * scale), Math.ceil(vp.height * scale), signal);
  const sx = raster.width / vp.width, sy = raster.height / vp.height;
  for (const id of ids) {
    const [left, top, right, bottom] = formulas.get(id).box;
    const x = Math.floor(left * sx), y = Math.floor(top * sy);
    const w = Math.ceil(right * sx) - x, h = Math.ceil(bottom * sy) - y;
    const crop = createCanvas(w, h);
    crop.getContext('2d').drawImage(raster, x, y, w, h, 0, 0, w, h);
    images.set(id, { image: await output.embedPng(crop.toBuffer('image/png')), width: w / sx, height: h / sy });
  }
  return images;
}

function wrap(text, measure, size, width) {
  const lines = [];
  let line = '';
  for (const word of text.trim().split(/\s+/u)) {
    const next = line ? line + ' ' + word : word;
    if (measure(next, size) <= width) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = '';
    for (const character of word) {
      if (line && measure(line + character, size) > width) {
        lines.push(line);
        line = '';
      }
      line += character;
    }
  }
  if (line) lines.push(line);
  return lines;
}

// A terminal right-hand side belongs after the translated quantity name.
// Sending the equals sign through MT as an opaque noun can move it inside
// that name, or separate a final numeric value from its printed unit.
function translationInput(block, formulas) {
  const match = /^([^.;:!?=]{2,160}?)\s+(PXM\d{4})(?:\s+((?:[kmunµμ]?(?:g|L|mol)|h|min|s|%)(?:\/(?:kg|L|h|min|s))?))?(\s+and|[.,;])?$/u.exec(block.text);
  if (!match || /PXM\d{4}/.test(match[1]) || !/^\s*=/.test(formulas.get(match[2])?.alt || '')) {
    return { id: block.id, text: block.text, suffix: '' };
  }
  const ending = match[4]?.trim() === 'and' ? ',' : (match[4] || '');
  return { id: block.id, text: match[1], suffix: ' ' + match[2] + (match[3] ? ' ' + match[3] : '') + ending };
}

function formulaDelimiters(text, source, formulas) {
  return text.replace(/PXM\d{4}(?!\d)/g, (id, offset) => {
    const formula = formulas.get(id);
    if (!formula) return id;
    for (const [open, close] of [['(', ')'], ['[', ']']]) {
      if (formula.alt.split(open).length <= formula.alt.split(close).length ||
          !source.includes(id + close) || text.slice(offset + id.length).trimStart().startsWith(close)) continue;
      return id + close;
    }
    return id;
  });
}

function addTranslationPages(output, { font, operators, symbols }, title, number, target, blocks, stats, formulas) {
  const supported = new Set(font.getCharacterSet());
  const symbolChars = new Set(symbols.getCharacterSet());
  const drawable = text => Array.from(text.normalize('NFC'), char => {
    if (/\s/u.test(char)) return ' ';
    if (supported.has(char.codePointAt(0)) || symbolChars.has(char.codePointAt(0))) return char;
    stats.missingGlyphs++;
    return '□';
  }).join('');
  let page, y;
  const left = 48;
  const bodyWidth = 499;
  const fontRuns = text => {
    // The full Korean font aliases these glyphs to CJK code points in its
    // PDF text map. Use their standard encoding so copying preserves the math.
    const runs = [];
    for (const char of text) {
      let face = supported.has(char.codePointAt(0)) ? font : symbols;
      if ('=×<>:~–'.includes(char)) face = operators;
      if ('≤≥≠'.includes(char)) face = symbols;
      if (runs.at(-1)?.face === face) runs.at(-1).part += char;
      else runs.push({ part: char, face });
    }
    return runs;
  };
  const measure = (text, size) => fontRuns(text).reduce((n, { part, face }) => n + face.widthOfTextAtSize(part, size), 0);
  const drawText = (text, x, y, size, color) => {
    for (const { part, face } of fontRuns(text)) {
      page.drawText(part, { x, y, font: face, size, color });
      x += face.widthOfTextAtSize(part, size);
    }
  };
  const draw = (text, size, color = ink) => {
    drawText(text, left, y, size, color);
    y -= size * 1.52;
  };
  let sheet = 0;
  const newPage = () => {
    page = output.addPage([595, 842]);
    y = 790;
    draw(`Paperdeck · ${target.toUpperCase()} · 원문 PDF ${number}쪽${sheet++ ? ' 계속' : ''}`, 11, green);
    page.drawLine({ start: { x: left, y: y + 2 }, end: { x: left + bodyWidth, y: y + 2 },
      thickness: .7, color: rgb(.72, .81, .76) });
    y -= 12;
  };
  const write = (text, size, color) => {
    for (const line of wrap(drawable(text), measure, size, bodyWidth)) {
      if (y < 53) newPage();
      draw(line, size, color);
    }
    y -= 9;
  };
  const writeWithMath = (text, size, color) => {
    const space = font.widthOfTextAtSize(' ', size);
    let row = [], used = 0;
    const flush = () => {
      if (!row.length) return;
      const height = Math.max(size * 1.52, ...row.map(run => (run.height || 0) + 3));
      if (y - height < 48) newPage();
      const center = y - height / 2 + size * .85;
      for (const run of row) {
        if (run.image) page.drawImage(run.image, { x: left + run.x, y: center - run.height / 2, width: run.width, height: run.height });
        else drawText(run.text, left + run.x, center - size * .32, size, color);
      }
      row = [];
      used = 0;
      y -= height;
    };
    for (const word of text.trim().split(/\s+/u)) {
      const runs = word.split(/(PXM\d{4}(?!\d))/u).filter(Boolean).flatMap(part => {
        const tile = formulas.get(part);
        if (!tile) return wrap(drawable(part), measure, size, bodyWidth).map(text =>
          ({ text, width: measure(text, size) }));
        const scale = Math.min(1, bodyWidth / tile.width, size * 3 / tile.height);
        return [{ image: tile.image, width: tile.width * scale, height: tile.height * scale }];
      });
      const width = runs.reduce((sum, run) => sum + run.width, 0);
      if (used && used + space + width > bodyWidth) flush();
      if (used) used += space;
      for (const run of runs) {
        if (used + run.width > bodyWidth) flush();
        row.push({ ...run, x: used });
        used += run.width;
      }
    }
    flush();
    y -= 9;
  };
  newPage();
  write(title, 15, green);
  if (!blocks.length) write('번역할 본문을 추출하지 못했습니다. 앞의 원문 지면을 확인하세요.', 11);
  for (const block of blocks) {
    if (!block.translation) write('번역 미완료 · 원문', 9, green);
    else if (block.review) write('? 추가 확인', 9, green);
    const text = block.translation || block.text;
    const writer = formulas.size && /PXM\d{4}/u.test(text) ? writeWithMath : write;
    writer(text, block.role?.endsWith('heading') || block.role === 'title' ? 13 : 10.5,
      block.role?.endsWith('heading') ? green : ink);
  }
}

export async function exportTranslatedPdf(bytes, { start, end, target, keepTerms, detectLayout, translate, signal }) {
  let input, loading;
  try {
    input = await PDFDocument.load(bytes);
    loading = pdfjs.getDocument({ data: new Uint8Array(bytes), standardFontDataUrl: fonts, cMapUrl: cmaps, cMapPacked: true,
      isEvalSupported: false, fontExtraProperties: true });
    const document = await loading.promise;
    const last = end ?? document.numPages;
    if (start > last || last > document.numPages) throw new ExportInputError('입력 PDF의 페이지 범위를 확인하세요.');
    const output = await PDFDocument.create();
    output.registerFontkit(fontkit);
    const font = await output.embedFont(await readFile(fontFile));
    const faces = { font, operators: await output.embedFont(StandardFonts.Helvetica), symbols: await output.embedFont(StandardFonts.Symbol) };
    const title = String(input.getTitle() || 'Paperdeck 번역').replace(/\s+/gu, ' ').trim().slice(0, 200);
    output.setTitle(`[${target.toUpperCase()}] ${title}`);
    output.setCreator('Paperdeck');
    const stats = { pages: last - start + 1, layoutPages: 0, translated: 0, review: 0, unresolved: 0,
      unmapped: 0, emptyPages: 0, termMatches: 0, termPreserved: 0, missingGlyphs: 0 };
    async function readPage(number) {
      if (number < 1 || number > document.numPages) return null;
      const page = await document.getPage(number);
      try {
        const { width, height } = page.getViewport({ scale: 1 });
        return { width, height, layout: await pageLayout(page, detectLayout, signal) };
      } finally {
        page.cleanup();
      }
    }
    let incoming = null, carried = false;
    let current = await readPage(start);
    if (start > 1) incoming = pageContinuation(await readPage(start - 1), current);
    for (let number = start; number <= last; number++) {
      signal.throwIfAborted();
      const next = await readPage(number + 1);
      const outgoing = pageContinuation(current, next);
      const { layout } = current;
      stats.layoutPages++;
      stats.unmapped += layout.unmappedProse.length;
      if (!layout.paragraphs.length) stats.emptyPages++;
      const blocks = continuationBlocks(layout.paragraphs, outgoing, incoming, carried)
        .filter(block => !block.continuationCue);
      const terms = keepTerms ? cleanPaperTerms([...pageDefinitionTerms(blocks),
        ...rankPaperTerms(title, blocks.map(block => block.text))]) : [];
      const resolved = new Map();
      const needsReview = new Set();
      for (const batch of translationBatches(blocks.filter(block => block.text.length <= 15000))) {
        signal.throwIfAborted();
        const prepared = new Map(batch.map(block => [block.id, { ...translationInput(block, layout.formulas), original: block.text }]));
        const input = Array.from(prepared.values(), ({ id, text }) => ({ id, text }));
        const reply = await translate({ blocks: input, includeDrafts: true, ...(keepTerms && {
          keepTerms: terms, terminology: { dictionary: true, rules: [] },
        }) }, signal);
        validateTranslationResponse(batch, reply);
        for (const id of reply.partial) needsReview.add(id);
        for (const { id, translation } of reply.translations) {
          const { suffix, original } = prepared.get(id);
          let text = academicProse(translation, target);
          if (suffix && target === 'ko') text = text.replace(/(?<=[A-Za-z])(?:에서는|에는)$/u, '');
          resolved.set(id, formulaDelimiters(text + suffix, original, layout.formulas));
        }
        for (const counts of Object.values(reply.terminology?.sources || {})) {
          stats.termMatches += counts.matched;
          stats.termPreserved += counts.preserved;
        }
      }
      for (const block of blocks) {
        if (block.columnTailAt && !resolved.has(block.columnTailAt)) resolved.delete(block.id);
      }
      stats.translated += resolved.size;
      stats.review += [...resolved.keys()].filter(id => needsReview.has(id)).length;
      stats.unresolved += blocks.length - resolved.size;
      const [original] = await output.copyPages(input, [number - 1]);
      original.node.delete(PDFName.of('Annots'));
      original.node.delete(PDFName.of('AA'));
      output.addPage(original);
      const translatedBlocks = blocks.map(block => ({ ...block, text: block.sourceText || block.text,
        translation: resolved.get(block.id), review: needsReview.has(block.id) }));
      const page = await document.getPage(number);
      const images = await embedFormulas(output, page, layout.formulas, translatedBlocks, signal);
      page.cleanup();
      addTranslationPages(output, faces, title, number, target, translatedBlocks, stats, images);
      const joined = outgoing && blocks.find(block => block.id.endsWith('-joined') && block.text.endsWith(outgoing.completed));
      carried = Boolean(joined && resolved.has(joined.id));
      incoming = outgoing;
      current = next;
    }
    signal.throwIfAborted();
    if (!stats.translated) throw new ExportInputError('선택한 페이지에 표시할 번역 결과가 없습니다.');
    return { data: await output.save(), stats: { ...stats, outputPages: output.getPageCount() } };
  } catch (error) {
    if (!input) throw new ExportInputError('열 수 없는 PDF입니다. 파일 형식과 암호를 확인하세요.');
    throw error;
  } finally {
    await loading?.destroy();
  }
}
