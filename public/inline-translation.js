import { academicProse, appendNotation } from './translation-overlay.js';

const slotId = /\bPXM(\d{4})(?![A-Za-z0-9])/g;
const control = /^[\x00-\x08\x0b-\x1f\x7f\ufffd]+$/u;
const cachedInk = new WeakMap();
const intersects = ([x, y, r, b], [a, c, z, d]) =>
  Math.min(r, z) - Math.max(x, a) > .55 && Math.min(b, d) - Math.max(y, c) > .55;

const inlineAssignment = /\b[A-Za-z][A-Za-z0-9_]{0,15}\s*=\s*[A-Za-z0-9_]+\s*[·⋅×*/]/u;

export function needsInlineRecovery(layout) {
  if (!layout.paragraphs.some(block => block.lines.length >= 2)) return false;
  if (layout.paragraphs.some(block => inlineAssignment.test(block.text))) return true;
  const recovered = new Set(layout.paragraphs.flatMap(block => block.displayLines?.filter(line => line.reconstructed)
    .flatMap(line => (line.extras || []).map(extra => extra.id)) || []));
  return layout.lines.filter(line => control.test(line.text)).length >= 6 &&
    layout.paragraphs.some(block => block.lines.length >= 2 &&
      ((/^(?:General|Subscripts)\.\s/i.test(block.text) && block.text.split(';').length >= 4) ||
        block.lines.some(line => /[\x00-\x08\x0b-\x1f]/u.test(line.text)) ||
        layout.lines.some(line => !recovered.has(line.id) && line.height < block.fontSize * .82 && /^[A-Za-z]{1,4}$/.test(line.text) &&
          block.lines.some(row => line.x > row.x && line.x < row.x + row.width &&
            line.baseline - row.baseline > .12 * row.height && line.baseline - row.baseline < .48 * row.height))));
}

// PDFium retains index geometry when PDF.js merges styled glyphs into a
// single run. If it recognizes every use of an indexed symbol, transfer just
// that information and keep PDF.js's text and operators.
function recoverIndexedSymbols(original, recovered) {
  const symbols = new Map();
  for (const match of recovered.matchAll(/\b([A-Za-z][A-Za-z0-9]{0,15})_\{([A-Za-z0-9]+)\}/g)) {
    const key = match[1] + match[2];
    const item = symbols.get(key) || { text: match[0], count: 0 };
    if (item.text !== match[0]) item.conflict = true;
    item.count++;
    symbols.set(key, item);
  }
  for (const [flat, { text, count, conflict }] of symbols) {
    const pattern = new RegExp('\\b' + flat + '\\b', 'g');
    if (!conflict && [...original.matchAll(pattern)].length === count) original = original.replace(pattern, text);
  }
  return original;
}

export function inlineCandidates(layout, plan, pageNumber, width, height) {
  const [pdfWidth, pdfHeight] = plan.size || [];
  if (!Number.isFinite(pdfWidth) || pdfWidth < 1 || Math.abs(pdfHeight / pdfWidth - height / width) > .008) return [];
  const scale = width / pdfWidth;
  const scaled = rect => rect.map(point => point * scale);
  const candidates = [];
  for (const block of plan.blocks || []) {
    const source = scaled(block.box);
    const [x, y, right, bottom] = source;
    if (x < 0 || y < 0 || right > width || bottom > height || bottom - y < 15) continue;
    if (layout.artwork.some(art => intersects(source, [art.left, art.top, art.right, art.bottom]))) continue;
    const owned = line => line.baseline >= y && line.baseline <= bottom + Math.max(1, line.height * .19) &&
      line.x >= x - line.height * .4 && line.x < right && line.x + line.width <= right + line.height * .4;
    const replaces = layout.paragraphs.filter(paragraph => {
      const lines = paragraph.displayLines || paragraph.lines;
      return lines.some(owned) && lines.every(owned);
    });
    if (!replaces.length) continue;
    if (layout.paragraphs.some(paragraph => !replaces.includes(paragraph) &&
        (paragraph.displayLines || paragraph.lines).some(owned))) continue;
    if (layout.lines.some(line => {
      const role = layout.protectedLines.get(line.id);
      return role && role !== 'equation' && intersects(source, [line.x, line.top, line.x + line.width, line.bottom]);
    })) continue;
    const hasFormulaTiles = block.formulas.length > 0;
    const original = replaces.length === 1 && inlineAssignment.test(replaces[0].text) ? replaces[0] : null;
    if (original && !hasFormulaTiles) {
      // Only the spelling changed. Use the normal fit path and keep the
      // original block ID, row boundaries and overflow handling.
      original.text = recoverIndexedSymbols(original.text, block.text);
      continue;
    }
    const kind = hasFormulaTiles ? 'inline-v2' : 'script';
    const fontSize = hasFormulaTiles ? block.fontSize * scale : replaces[0].fontSize;
    candidates.push({ id: `${kind}-p${pageNumber}-${Math.round(block.box[0] * 10)}-${Math.round(block.box[1] * 10)}`,
      text: block.text, x, top: y, fontSize, source, textBox: scaled(block.textBox || block.box),
      cover: block.cover?.map(scaled),
      formulas: block.formulas.map(formula => ({
        box: scaled(formula.box), glyphs: formula.glyphs.map(scaled), neighbors: (formula.neighbors || []).map(scaled),
      })),
      replaces: replaces.map(paragraph => paragraph.id) });
  }
  return candidates;
}

function imageForFormula(owner, canvas, crop, width, height) {
  const [left, top, right, bottom] = crop.box;
  const tile = owner.createElement('canvas');
  const horizontal = canvas.width / width;
  const vertical = canvas.height / height;
  const startX = Math.floor(left * horizontal);
  const startY = Math.floor(top * vertical);
  tile.width = Math.ceil(right * horizontal) - startX;
  tile.height = Math.ceil(bottom * vertical) - startY;
  if (!tile.width || !tile.height) return null;
  const ink = tile.getContext('2d');
  ink.beginPath();
  for (const [x, y, r, b] of crop.glyphs) {
    const gx = Math.floor((x - .16) * horizontal), gy = Math.floor((y - .16) * vertical);
    ink.rect(gx - startX, gy - startY, Math.ceil((r + .16) * horizontal) - gx, Math.ceil((b + .16) * vertical) - gy);
  }
  ink.clip();
  ink.drawImage(canvas, -startX, -startY);
  if (crop.neighbors?.length) {
    const data = ink.getImageData(0, 0, tile.width, tile.height);
    const distance = (x, y, regions) => {
      let best = Infinity;
      for (const [l, t, r, b] of regions) {
        if (x < l - .24 || x > r + .24 || y < t - .24 || y > b + .24) continue;
        best = Math.min(best, ((x - (l + r) / 2) / Math.max(1, r - l)) ** 2 +
          ((y - (t + b) / 2) / Math.max(1, b - t)) ** 2);
      }
      return best;
    };
    for (let row = 0; row < tile.height; row++) {
      for (let column = 0; column < tile.width; column++) {
        const offset = (row * tile.width + column) * 4;
        if (!data.data[offset + 3]) continue;
        const x = (startX + column + .5) / horizontal, y = (startY + row + .5) / vertical;
        const neighbor = distance(x, y, crop.neighbors);
        if (neighbor < distance(x, y, crop.glyphs)) data.data[offset + 3] = 0;
      }
    }
    ink.putImageData(data, 0, 0);
  }
  return { url: tile.toDataURL(), width: tile.width / horizontal, height: tile.height / vertical };
}

export function detectedFormulaTiles(canvas, formulas, width, height) {
  const tiles = new Map();
  if (!canvas || !formulas?.size) return tiles;
  if (!cachedInk.has(canvas)) cachedInk.set(canvas, new Map());
  const cache = cachedInk.get(canvas);
  for (const [key, crop] of formulas) {
    if (!cache.has(key)) {
      const tile = imageForFormula(canvas.ownerDocument, canvas, crop, width, height);
      if (tile) cache.set(key, { ...tile, alt: crop.alt, tail: crop.tail });
    }
    if (cache.has(key)) tiles.set(key, cache.get(key));
  }
  return tiles;
}

function appendInlineText(container, text, tiles) {
  let start = 0;
  for (const match of text.matchAll(slotId)) {
    appendNotation(container, text.slice(start, match.index));
    const tile = tiles[Number(match[1]) - 1];
    const image = container.ownerDocument.createElement('img');
    image.src = tile.url;
    image.width = tile.width;
    image.height = tile.height;
    image.alt = '수식';
    image.style.cssText = `width:${tile.width}px;height:${tile.height}px;vertical-align:middle`;
    container.append(image);
    start = match.index + match[0].length;
  }
  appendNotation(container, text.slice(start));
}

function inkCover(owner, block) {
  const [x, y, right, bottom] = block.source;
  const cover = owner.createElement(block.cover ? 'img' : 'span');
  cover.className = 'translation-cover';
  cover.dataset.blockId = block.id;
  const width = right - x, height = bottom - y;
  cover.style.cssText = `left:${x}px;top:${y}px;width:${width}px;height:${height}px`;
  if (block.cover) {
    const protectedInk = block.cover.map(([l, t, r, b]) =>
      `<rect x="${l-x-.48}" y="${t-y-.48}" width="${r-l+.96}" height="${b-t+.96}" fill="black"/>`).join('');
    cover.alt = '';
    cover.style.background = 'transparent';
    cover.src = 'data:image/svg+xml,' + encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">
        <mask id="ink" maskUnits="userSpaceOnUse"><rect width="${width}" height="${height}" fill="white"/>${protectedInk}</mask>
        <rect width="${width}" height="${height}" fill="white" mask="url(#ink)"/></svg>`);
  }
  return cover;
}

export function fitInlineBlocks(layer, blocks, results, partial, language) {
  const accepted = [];
  const canvas = layer.parentElement.querySelector('canvas');
  if (!canvas || !blocks.length) return accepted;
  const owner = layer.ownerDocument;
  const width = layer.parentElement.clientWidth;
  const height = layer.parentElement.clientHeight;
  if (!cachedInk.has(canvas)) cachedInk.set(canvas, new Map());
  const cache = cachedInk.get(canvas);
  for (const block of blocks) {
    const saved = results.get(block.id);
    if (!saved) continue;
    const slots = [...saved.matchAll(slotId)].map(match => Number(match[1])).sort((a, b) => a - b);
    if (slots.length !== block.formulas.length || slots.some((slot, index) => slot !== index + 1)) continue;
    const [x, y, right, bottom] = block.textBox;
    const node = owner.createElement('div');
    node.className = 'translated-line inline-translation';
    if (partial.has(block.id)) node.classList.add('translation-review-text');
    node.dataset.blockId = block.id;
    const usableWidth = right - x;
    const usableHeight = bottom - y;
    node.style.cssText = `left:${x}px;top:${y}px;width:${usableWidth}px;height:${usableHeight}px;visibility:hidden`;
    const body = owner.createElement('div');
    node.append(body);
    if (!cache.has(block.id)) cache.set(block.id, block.formulas.map(formula => imageForFormula(owner, canvas, formula, width, height)));
    const tiles = cache.get(block.id);
    if (tiles.some(tile => !tile)) continue;
    appendInlineText(body, academicProse(saved, language), tiles);
    layer.append(node);
    let fits = false;
    for (const ratio of [1, .96, .92, .88, .84]) {
      const fontSize = block.fontSize * ratio;
      node.style.fontSize = `${fontSize}px`;
      if (body.scrollWidth <= usableWidth + 1 && body.getBoundingClientRect().height <= usableHeight + .25) {
        fits = true;
        break;
      }
    }
    node.remove();
    if (!fits) continue;
    node.style.visibility = '';
    accepted.push({ block, cover: inkCover(owner, block), node });
  }
  return accepted;
}
