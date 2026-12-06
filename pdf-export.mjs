import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument, PDFName, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { layoutForTranslation } from './public/pdf-protection.js';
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

async function pageLayout(page, detectLayout, signal) {
  const viewport = page.getViewport({ scale: 1 });
  const [content, operators] = await Promise.all([page.getTextContent(), page.getOperatorList()]);
  signal.throwIfAborted();
  const source = createCanvas(800, 800);
  const ctx = source.getContext('2d');
  const task = page.render({ canvas: source, canvasContext: ctx, viewport,
    transform: [800 / viewport.width, 0, 0, 800 / viewport.height, 0, 0] });
  const abort = () => task.cancel();
  signal.addEventListener('abort', abort, { once: true });
  try {
    await task.promise;
  } finally {
    signal.removeEventListener('abort', abort);
  }
  signal.throwIfAborted();
  const raster = Buffer.from(ctx.getImageData(0, 0, 800, 800).data).toString('base64');
  const { regions } = await detectLayout({ rgba: raster }, signal);
  return layoutForTranslation(page, viewport, content, operators, pdfjs, regions);
}

function wrap(text, font, size, width) {
  const lines = [];
  let line = '';
  for (const word of text.trim().split(/\s+/u)) {
    const next = line ? line + ' ' + word : word;
    if (font.widthOfTextAtSize(next, size) <= width) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = '';
    for (const character of word) {
      if (line && font.widthOfTextAtSize(line + character, size) > width) {
        lines.push(line);
        line = '';
      }
      line += character;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function addTranslationPages(output, font, title, number, target, blocks, stats) {
  const supported = new Set(font.getCharacterSet());
  const drawable = text => Array.from(text.normalize('NFC'), char => {
    if (/\s/u.test(char)) return ' ';
    if (supported.has(char.codePointAt(0))) return char;
    stats.missingGlyphs++;
    return '□';
  }).join('');
  let page, y;
  const left = 48;
  const bodyWidth = 499;
  const draw = (text, size, color = ink) => {
    page.drawText(text, { x: left, y, font, size, color });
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
    for (const line of wrap(drawable(text), font, size, bodyWidth)) {
      if (y < 53) newPage();
      draw(line, size, color);
    }
    y -= 9;
  };
  newPage();
  write(title, 15, green);
  if (!blocks.length) write('번역할 본문을 추출하지 못했습니다. 앞의 원문 지면을 확인하세요.', 11);
  for (const block of blocks) {
    if (!block.translation) write('번역 미완료 · 원문', 9, green);
    write(block.translation || block.text, block.role?.endsWith('heading') || block.role === 'title' ? 13 : 10.5,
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
    const title = String(input.getTitle() || 'Paperdeck 번역').replace(/\s+/gu, ' ').trim().slice(0, 200);
    output.setTitle(`[${target.toUpperCase()}] ${title}`);
    output.setCreator('Paperdeck');
    const stats = { pages: last - start + 1, layoutPages: 0, translated: 0, unresolved: 0,
      unmapped: 0, emptyPages: 0, termMatches: 0, termPreserved: 0, missingGlyphs: 0 };
    for (let number = start; number <= last; number++) {
      signal.throwIfAborted();
      const page = await document.getPage(number);
      const layout = await pageLayout(page, detectLayout, signal);
      page.cleanup();
      stats.layoutPages++;
      stats.unmapped += layout.unmappedProse.length;
      if (!layout.paragraphs.length) stats.emptyPages++;
      const blocks = layout.paragraphs.map(({ id, role, text }) => ({ id, role, text }));
      const terms = keepTerms ? cleanPaperTerms([...pageDefinitionTerms(blocks),
        ...rankPaperTerms(title, blocks.map(block => block.text))]) : [];
      const resolved = new Map();
      for (const batch of translationBatches(blocks.filter(block => block.text.length <= 15000))) {
        signal.throwIfAborted();
        const input = batch.map(({ id, text }) => ({ id, text }));
        const reply = await translate(keepTerms
          ? { blocks: input, keepTerms: terms, terminology: { dictionary: true, rules: [] } }
          : input, signal);
        validateTranslationResponse(batch, reply);
        const partial = new Set(reply.partial);
        for (const { id, translation } of reply.translations) {
          if (!partial.has(id)) resolved.set(id, academicProse(translation, target));
        }
        for (const counts of Object.values(reply.terminology?.sources || {})) {
          stats.termMatches += counts.matched;
          stats.termPreserved += counts.preserved;
        }
      }
      stats.translated += resolved.size;
      stats.unresolved += blocks.length - resolved.size;
      const [original] = await output.copyPages(input, [number - 1]);
      original.node.delete(PDFName.of('Annots'));
      original.node.delete(PDFName.of('AA'));
      output.addPage(original);
      addTranslationPages(output, font, title, number, target,
        blocks.map(block => ({ ...block, translation: resolved.get(block.id) })), stats);
    }
    signal.throwIfAborted();
    if (!stats.translated) throw new ExportInputError('선택한 페이지에서 검증을 마친 번역이 없습니다.');
    return { data: await output.save(), stats: { ...stats, outputPages: output.getPageCount() } };
  } catch (error) {
    if (!input) throw new ExportInputError('열 수 없는 PDF입니다. 파일 형식과 암호를 확인하세요.');
    throw error;
  } finally {
    await loading?.destroy();
  }
}
