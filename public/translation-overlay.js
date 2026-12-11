import { hasUnreadableText } from './pdf-layout.js';

const typeface = 'Pretendard Variable';
const sans = `'${typeface}', 'Noto Sans KR', 'Malgun Gothic', sans-serif`;
const fontReady = new WeakMap();

export function loadTranslationTypeface(owner = document) {
  // Use the same face for canvas width calculations and visible glyphs.
  if (!fontReady.has(owner)) fontReady.set(owner, owner.fonts.load(`400 12px "${typeface}"`, '한글 AUC 0.86 mg/L').catch(() => []));
  return fontReady.get(owner);
}
const koreanGraphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('ko', { granularity: 'grapheme' }) : null;
const splitGraphemes = text => koreanGraphemes
  ? Array.from(koreanGraphemes.segment(text), ({ segment }) => segment)
  : Array.from(text);
const notation = /([A-Za-zσ][A-Za-z0-9]{0,15})([_^])\{([A-Za-z0-9_,⋅·/-]+)\}/g;
const formulaMarker = /\bPXM\d{4}\b/g;
const atomicText = new RegExp(`${notation.source}|${formulaMarker.source}`, 'g');
const sentenceEnding = /[가-힣]+(?:다|요)(?=(?:\s*(?:\[[\d,– -]+\]|\([\d,– -]+\)))*\s*(?:[.!?。]|$))/gu;
const conversationalEnding = /(?:이에요|예요|해요|돼요|있어요|없어요|았어요|었어요|였어요|했어요)$/u;
const plainEnding = {
  '이에요': '이다', '예요': '이다', '해요': '하다', '돼요': '되다', '있어요': '있다', '없어요': '없다',
  '았어요': '았다', '었어요': '었다', '였어요': '였다', '했어요': '했다',
};

function formalPredicate(word) {
  if (word.endsWith('니다')) return word.replace(/(?<=니다)(?:입니다|습니다)+$/u, '');
  const predicate = word.replace(conversationalEnding, ending => plainEnding[ending]);
  if (!predicate.endsWith('다')) return word;
  if (predicate.endsWith('는다')) return predicate.slice(0, -2) + '습니다';
  const stem = predicate.slice(0, -1);
  const last = stem.charCodeAt(stem.length - 1);
  const coda = (last - 0xac00) % 28;
  // Vowel stems and plain endings with ㄴ take ㅂ니다. ㄹ also drops before ㅂ.
  if (coda === 0 || coda === 4 || coda === 8) return stem.slice(0, -1) + String.fromCharCode(last - coda + 17) + '니다';
  return stem + '습니다';
}

export const academicProse = (text, language = 'ko') => language !== 'ko' ? text : text.replace(sentenceEnding, formalPredicate)
  .replace(/하십시오(?=\s*(?:[.!?:]|$))/gu, '합니다')
  .replace(/하자(?=\s*:)/gu, '합니다');

const formulaScale = (tile, fontSize) => Math.min(1, fontSize * 1.04 / tile.height);

export function appendNotation(container, text, tiles, fontSize) {
  let offset = 0;
  for (const match of text.matchAll(atomicText)) {
    container.append(text.slice(offset, match.index));
    if (match[1]) {
      container.append(match[1]);
      const script = container.ownerDocument.createElement(match[2] === '^' ? 'sup' : 'sub');
      script.style.cssText = 'font-size:.7em;line-height:0';
      script.textContent = match[3];
      container.append(script);
    } else {
      const tile = tiles?.get(match[0]);
      if (tile) {
        const image = container.ownerDocument.createElement('img');
        const ratio = formulaScale(tile, fontSize || 15);
        image.className = 'inline-math-tile';
        image.dataset.mathId = match[0];
        image.alt = tile.alt;
        image.src = tile.url;
        image.style.cssText = `width:${tile.width * ratio}px;height:${tile.height * ratio}px`;
        container.append(image);
      } else container.append('[수식]');
    }
    offset = match.index + match[0].length;
  }
  container.append(text.slice(offset));
}

function layoutGraphemes(text) {
  const result = [];
  let offset = 0;
  for (const match of text.matchAll(atomicText)) {
    result.push(...splitGraphemes(text.slice(offset, match.index)), match[0]);
    offset = match.index + match[0].length;
  }
  result.push(...splitGraphemes(text.slice(offset)));
  return result;
}

function measuredWidth(context, value, fontSize, tiles) {
  let offset = 0, width = 0;
  const plain = value.replace(notation, '$1$3');
  for (const match of plain.matchAll(formulaMarker)) {
    const tile = tiles?.get(match[0]);
    width += context.measureText(plain.slice(offset, match.index)).width +
      (tile ? tile.width * formulaScale(tile, fontSize) : context.measureText('[수식]').width);
    offset = match.index + match[0].length;
  }
  return width + context.measureText(plain.slice(offset)).width;
}

const overlapsArtwork = (box, artwork) => artwork.some(image =>
  Math.min(image.right, box.left + box.width) - Math.max(image.left, box.left) > .35 &&
  Math.min(image.bottom, box.top + box.height) - Math.max(image.top, box.top) > .35);
const inkClearance = line => Math.min(1.2, line.height * .12);

function coverOriginalInk(covers, sourceLines, neighbors, artwork, width, height) {
  const output = [...covers];
  const covered = (line, box) => box.left <= line.x + .65 && box.left + box.width >= line.x + line.width - .65 &&
    box.top <= line.baseline - line.height * .61 && box.top + box.height >= line.baseline + line.height * .07;
  for (const line of sourceLines) {
    if (line.width < 12 || output.some(box => covered(line, box))) continue;
    const left = Math.max(0, line.x - .3);
    const right = Math.min(width, line.x + line.width + .4);
    const top = Math.max(0, line.baseline - line.height * .83);
    const bottom = Math.min(height, line.baseline + line.height * .22);
    const box = { left, top, width: right - left, height: bottom - top };
    const overlapsText = neighbors.some(neighbor =>
      Math.min(right, neighbor.x + neighbor.width) - Math.max(left, neighbor.x) > .25 &&
      Math.min(bottom, neighbor.top) - Math.max(top, neighbor.bottom) > .25);
    if (overlapsText || overlapsArtwork(box, artwork)) return null;
    output.push(box);
  }
  return output;
}

function lineSlot(line, rightEdge, allLines, pageWidth, pageHeight, protectedLines, artwork) {
  const inkRight = line.x + line.width;
  const edge = line.height * .075;
  let left = Math.max(0, line.x - edge);
  let right = Math.min(pageWidth, rightEdge + edge);
  let top = Math.max(0, line.top);
  let bottom = Math.min(pageHeight, line.bottom);
  for (const neighbor of allLines) {
    if (neighbor === line) continue;
    const protection = protectedLines?.get(neighbor.id);
    const clearance = protection?.endsWith('equation') ? inkClearance(neighbor) :
      protection?.startsWith('figure ') ? 1 : 0;
    if (neighbor.bottom + clearance <= top || neighbor.top - clearance >= bottom) continue;
    const neighborRight = neighbor.x + neighbor.width;
    if (neighbor.x >= right || neighborRight <= left) continue;
    const otherBaseline = neighbor.baseline;
    const baseline = line.baseline;
    if (neighborRight <= line.x) {
      left = Math.max(left, (line.x + neighborRight) / 2);
      continue;
    }
    if (neighbor.x >= inkRight) {
      right = Math.min(right, neighbor.x - edge, (rightEdge + neighbor.x) / 2);
      continue;
    }
    if (Math.abs(otherBaseline - baseline) < Math.min(line.height, neighbor.height) * .4) return null;
    if (otherBaseline < baseline) {
      top = Math.max(top, protection ? neighbor.bottom + clearance : (line.top + neighbor.bottom) / 2);
    } else {
      bottom = Math.min(bottom, protection ? neighbor.top - clearance : (line.bottom + neighbor.top) / 2);
    }
  }
  for (const image of artwork) {
    if (image.bottom <= top || image.top >= bottom || image.right <= left || image.left >= right) continue;
    if (image.left >= inkRight - .35) right = Math.min(right, image.left);
    else if (image.right <= line.x + .35) left = Math.max(left, image.right);
    else if (image.top >= line.baseline + line.height * .09) bottom = Math.min(bottom, image.top);
    else if (image.bottom <= line.baseline - line.height * .68) top = Math.max(top, image.bottom);
  }
  const slot = { left, top, width: right - left, height: bottom - top,
    inset: Math.max(0, line.x - left), textWidth: Math.min(rightEdge, right) - line.x };
  return right > left && bottom > top && !overlapsArtwork(slot, artwork) ? slot : null;
}

function fitLine(graphemes, start, width, fontSize, measure, keepWords = false) {
  let end = start, lastSpace = -1, text = '';
  while (end < graphemes.length) {
    const char = graphemes[end];
    if (measure(text + char) > width) break;
    if (/\s/u.test(char)) lastSpace = end;
    text += char;
    end++;
  }
  if (end < graphemes.length && !/\s/u.test(graphemes[end]) && lastSpace > start) {
    const insideKorean = /\p{Script=Hangul}/u.test(graphemes[end - 1]) && /\p{Script=Hangul}/u.test(graphemes[end]);
    if (keepWords || !insideKorean || width - measure(graphemes.slice(start, lastSpace).join('')) < fontSize * 1.25) end = lastSpace;
  }
  return end;
}

export function fitTranslation(block, text, lines, pageWidth, pageHeight, measureContext, protectedLines, artwork = [], pageScale = 1, tiles) {
  const family = sans;
  const headline = block.role === 'title' || block.role === 'abstract-heading' || block.role === 'section-heading';
  const fontWeight = headline ? 600 : 400;
  const fittingScales = headline ? [1, .95, .90, .85, .80, .76] : [1, .96, .92, .88, .84, .80, .76, .72];
  const own = new Set(block.lines);
  const neighbors = lines.filter(line => !own.has(line));
  const textLines = block.displayLines || block.lines.filter(line => !/^[®™©]$/.test(line.text));
  const symbols = neighbors.filter(line => !protectedLines?.has(line.id) && /^[®™©]$/.test(line.text) &&
    textLines.some(target => line.x >= target.x && line.x + line.width <= target.x + target.width &&
      target.baseline > line.baseline && target.baseline - line.baseline <= target.height * .62));
  const otherText = neighbors.filter(line => !symbols.includes(line));
  const graphemes = layoutGraphemes(text.trim().replace(/\s+/g, ' '));
  const longest = Math.max(...textLines.map(line => line.width));
  const spansColumns = textLines.some(line => line.x - textLines[0].x > pageWidth * .24);
  const wrapsFigure = block.role === 'abstract' && textLines.slice(0, -1).some(line => line.width < longest * .72) &&
    textLines.slice(0, -1).some(line => line.width > longest * .92);
  let currentFont;
  const setFont = size => { currentFont = size; measureContext.font = `${fontWeight} ${size}px ${family}`; };
  const measure = value => measuredWidth(measureContext, value, currentFont, tiles);
  const canJustify = (value, width, fontSize) =>
    !headline && (value.match(/[가-힣]/g) || []).length >= value.length * .32 &&
    width - measure(value) < Math.max(fontSize * 2, value.length * fontSize * .095);
  const protectedNeighbors = otherText.filter(line => protectedLines?.has(line.id));
  const verifiedCovers = covers => {
    const complete = coverOriginalInk(covers, block.lines, otherText, artwork, pageWidth, pageHeight);
    if (complete?.some(box => protectedNeighbors.some(line => {
      const guard = protectedLines.get(line.id)?.endsWith('equation') ? inkClearance(line) : 0;
      return Math.min(box.left + box.width, line.x + line.width) - Math.max(box.left, line.x) > .23 &&
        Math.min(box.top + box.height, line.bottom + guard) - Math.max(box.top, line.top - guard) > .2;
    }))) return null;
    return complete;
  };
  if (textLines.length >= 2 && !wrapsFigure && !spansColumns) {
    const pad = block.fontSize * .1;
    const left = Math.max(0, block.x - pad);
    let top = Math.max(0, Math.min(...block.lines.map(line => line.top)) - pad);
    const right = Math.min(pageWidth, block.x + block.width + pad);
    let bottom = Math.min(pageHeight, Math.max(...block.lines.map(line => line.bottom)) + pad);
    const first = textLines[0], last = textLines.at(-1);
    const adjacent = otherText.filter(line => line.x < right && line.x + line.width > left);
    for (const line of adjacent) {
      const preserve = protectedLines?.has(line.id);
      if (line.baseline < first.baseline && line.bottom > top) {
        top = Math.max(top, preserve ? line.bottom : (line.bottom + first.top) / 2);
      }
      if (line.baseline > last.baseline && line.top < bottom) {
        bottom = Math.min(bottom, preserve ? line.top : (line.top + last.bottom) / 2);
      }
    }
    const meetsOtherText = adjacent.some(line => line.top + .35 < bottom && line.bottom - .35 > top &&
      (protectedLines?.has(line.id) || line.baseline >= first.baseline && line.baseline <= last.baseline));
    const cover = { left, top, width: right - left, height: bottom - top };
    if (!meetsOtherText && bottom > top && !overlapsArtwork(cover, artwork)) {
      for (const scale of fittingScales) {
        const fontSize = block.fontSize * scale * pageScale;
        const lineHeight = fontSize * 1.19;
        setFont(fontSize);
        const runs = [];
        let offset = 0;
        for (let y = top + pad; y + lineHeight <= bottom && offset < graphemes.length; y += lineHeight) {
          const end = fitLine(graphemes, offset, cover.width - 2 * pad - 1, fontSize, measure, headline);
          if (end === offset) break;
          const value = graphemes.slice(offset, end).join('').trimEnd();
          offset = end;
          while (offset < graphemes.length && /\s/u.test(graphemes[offset])) offset++;
          runs.push({ left, top: y, width: cover.width, height: lineHeight, inset: pad,
            textWidth: cover.width - 2 * pad, text: value,
            justify: offset < graphemes.length && canJustify(value, cover.width - 2 * pad, fontSize) });
        }
        if (offset === graphemes.length) {
          const covers = verifiedCovers([cover]);
          if (covers) return { family, fontSize, fontWeight, runs, covers };
          break;
        }
      }
    }
  }
  // Most lines of a justified source paragraph share a right edge. Reuse that
  // edge when rewrapping Korean; a short source last line is not a width cap.
  const rightEdge = Math.max(...textLines.map((line) => line.x + line.width));
  const fullWidth = textLines.filter((line) => rightEdge - line.x - line.width < block.fontSize * .65).length;
  const justified = !headline && textLines.length >= 3 && fullWidth >= 2;
  const slots = textLines.map((line, i) => {
    const previous = textLines[i - 1];
    const columnEdge = spansColumns ? Math.max(...textLines.filter(candidate =>
      Math.abs(candidate.x - line.x) < pageWidth * .12).map(candidate => candidate.x + candidate.width)) : rightEdge;
    const nearbyWidth = textLines.length === 1 && !headline ? Math.max(line.x + line.width,
      ...otherText.filter(candidate => !protectedLines?.has(candidate.id) &&
        Math.abs(candidate.x - line.x) < line.height && Math.abs(candidate.y - line.y) < line.height * 3 &&
        candidate.width >= line.height * 5 && candidate.height >= line.height * .85 && candidate.height <= line.height * 1.17)
        .map(candidate => candidate.x + candidate.width)) : line.x + line.width;
    const edge = justified && !wrapsFigure ? columnEdge : wrapsFigure && i === textLines.length - 1 && previous
      ? Math.max(line.x + line.width, previous.x + previous.width) : line.x + line.width;
    return lineSlot(line, Math.max(edge, nearbyWidth), otherText, pageWidth, pageHeight, protectedLines, artwork);
  });
  if (slots.some((slot) => !slot)) return null;
  for (const scale of fittingScales) {
    const fontSize = block.fontSize * scale * pageScale;
    setFont(fontSize);
    const metrics = measureContext.measureText('한글Ag');
    const minHeight = Math.max(fontSize, metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent);
    const runs = [];
    let offset = 0;
    for (const slot of slots) {
      const usable = minHeight <= slot.height && slot.textWidth > 1;
      const end = usable ? fitLine(graphemes, offset, slot.textWidth - .75, fontSize, measure, headline) : offset;
      const value = graphemes.slice(offset, end).join('').trimEnd();
      offset = end;
      while (offset < graphemes.length && /\s/u.test(graphemes[offset])) offset++;
      runs.push({ ...slot, text: value, justify: justified && offset < graphemes.length && canJustify(value, slot.textWidth, fontSize) });
    }
    if (offset === graphemes.length && runs.length === slots.length) {
      const covers = verifiedCovers(slots.concat(symbols.map(line => ({
        left: line.x, top: line.top, width: line.width, height: line.bottom - line.top,
      }))));
      if (covers) return { family, fontSize, fontWeight, runs, covers };
      return null;
    }
  }
  return null;
}

const inkBox = line => ({ left: line.x - .35, right: line.x + line.width + .35,
  top: line.baseline - line.height * .84, bottom: line.baseline + line.height * .19 });
const toCover = ({ left, top, right, bottom }) => ({ left, top, width: right - left, height: bottom - top });
const intersects = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

function freeSpans(left, right, top, bottom, obstacles) {
  const spans = [];
  for (const box of obstacles) {
    if (box.top >= bottom || box.bottom <= top || box.right <= left || box.left >= right) continue;
    if (box.left > left) spans.push({ left, right: box.left });
    left = Math.max(left, box.right);
    if (left >= right) return spans;
  }
  if (left < right) spans.push({ left, right });
  return spans;
}

function compactTranslation(block, text, lines, width, height, measureContext, artwork, occupied, tiles) {
  const own = new Set(block.lines.map(line => line.id));
  const textLines = block.displayLines || block.lines;
  const size = block.fontSize;
  const midpoint = width / 2;
  const leftLines = textLines.filter(line => line.x + line.width <= midpoint);
  const rightLines = textLines.filter(line => line.x >= midpoint);
  const groups = leftLines.length && rightLines.length && leftLines.length + rightLines.length === textLines.length
    ? [leftLines, rightLines] : [textLines];
  const obstacles = [...lines.filter(line => !own.has(line.id) && line.width > 0).map(inkBox), ...artwork, ...occupied]
    .sort((a, b) => a.left - b.left);
  const regions = groups.map(rows => {
    const start = Math.min(...rows.map(line => line.x));
    const end = Math.max(...rows.map(line => line.x + line.width));
    const top = Math.max(0, Math.min(...rows.map(line => line.top)) - size * .18);
    const bottom = Math.min(height, Math.max(...rows.map(line => line.bottom)) + size * .22);
    const columnEdge = end <= midpoint ? midpoint : width;
    const nearby = lines.filter(line => Math.abs(line.x - start) <= size && line.x + line.width <= columnEdge &&
      line.top <= bottom + size * 12 && line.bottom >= top - size * 12);
    const right = Math.min(columnEdge, Math.max(end, ...nearby.map(line => line.x + line.width)) + size * .3);
    const bounds = { left: Math.max(0, start - size * .12), right, top, bottom };
    return { ...bounds, obstacles: obstacles.filter(box => intersects(box, bounds)) };
  });
  const sourceCovers = block.lines.flatMap(line => {
    const box = { left: line.x - .5, right: line.x + line.width + .5,
      top: Math.max(0, line.top - .2), bottom: Math.min(height, line.bottom + .2) };
    const touching = obstacles.filter(other => intersects(box, other));
    const edges = [...new Set([box.top, box.bottom, ...touching.flatMap(other => [other.top, other.bottom])
      .filter(y => y > box.top && y < box.bottom)])].sort((a, b) => a - b);
    return edges.slice(1).flatMap((bottom, i) => freeSpans(Math.max(0, box.left), Math.min(width, box.right),
      edges[i], bottom, touching).map(span => ({ ...span, top: edges[i], bottom })));
  });
  const graphemes = layoutGraphemes(text.trim().replace(/\s+/gu, ' '));
  const fontWeight = /heading$|^title$/u.test(block.role || '') ? 600 : 400;
  for (const scale of [.98, .94, .90, .86, .82, .78, .74, .70, .66, .62, .58]) {
    const fontSize = size * scale;
    const lineHeight = fontSize * (scale >= .82 ? 1.15 : 1.09);
    measureContext.font = `${fontWeight} ${fontSize}px ${sans}`;
    const measure = value => measuredWidth(measureContext, value, fontSize, tiles);
    const runs = [];
    let offset = 0;
    for (const region of regions) {
      for (let y = region.top; y + lineHeight <= region.bottom + .05 && offset < graphemes.length; y += lineHeight) {
        for (const span of freeSpans(region.left, region.right, y, y + lineHeight, region.obstacles)) {
          if (offset >= graphemes.length || span.right - span.left < fontSize * 2.5) continue;
          const textWidth = span.right - span.left - .85;
          const end = fitLine(graphemes, offset, textWidth, fontSize, measure);
          if (end === offset) continue;
          const value = graphemes.slice(offset, end).join('').trimEnd();
          offset = end;
          while (offset < graphemes.length && /\s/u.test(graphemes[offset])) offset++;
          runs.push({ left: span.left, top: y, width: span.right - span.left, height: lineHeight,
            textWidth, inset: 0, text: value });
        }
      }
    }
    if (offset === graphemes.length) return { family: sans, fontWeight, fontSize, runs,
      covers: [...sourceCovers.map(toCover), ...runs], compact: true };
  }

  // Keep even an unusually long translation at its anchor. Only use an
  // independently scrollable box when the original area cannot fit all lines.
  let box, area = 0;
  for (const region of regions) {
    const edges = [...new Set([region.top, region.bottom, ...region.obstacles.flatMap(obstacle => [obstacle.top, obstacle.bottom])
      .filter(y => y > region.top && y < region.bottom)])].sort((a, b) => a - b);
    for (let i = 0; i < edges.length - 1; i++) for (const bottom of edges.slice(i + 1)) {
      const top = edges[i];
      if (bottom - top < size * .85) continue;
      for (const span of freeSpans(region.left, region.right, top, bottom, region.obstacles)) {
        const available = (span.right - span.left) * (bottom - top);
        if (span.right - span.left >= size * 2.5 && available > area) {
          box = toCover({ ...span, top, bottom });
          area = available;
        }
      }
    }
  }
  return box ? { family: sans, fontWeight, fontSize: size * .78, covers: [...sourceCovers.map(toCover), box],
    runs: [], compact: true, scroll: box } : null;
}

export function paintTranslationLayer(layer, paragraphs, lines, width, height, translations, onDetails, protectedLines, artwork, language, partial, pinned = [], tiles) {
  const document = layer.ownerDocument;
  const measure = document.createElement('canvas').getContext('2d');
  const background = document.createDocumentFragment();
  const fragment = document.createDocumentFragment();
  const overflow = [];
  const canvas = layer.parentElement?.querySelector('canvas');
  const source = canvas?.getContext('2d');
  const sampleBackground = (x, y) => {
    if (!source || x < 0 || y < 0 || y >= height) return '#fff';
    const data = source.getImageData(Math.floor(x * canvas.width / width), Math.floor(y * canvas.height / height), 1, 1).data;
    return data[3] === 255 && Math.min(...data.slice(0, 3)) >= 225
      ? `rgb(${data[0]}, ${data[1]}, ${data[2]})` : '#fff';
  };
  const ready = paragraphs.filter(block => !hasUnreadableText(block.text) && translations.has(block.id))
    .map(block => {
      let translated = academicProse(translations.get(block.id), language);
      if (tiles?.size) {
        // In the reading layer, the tile already contains a fused delimiter.
        translated = translated.replace(/(\bPXM\d{4}\b)\s*([)\]])/g,
          (whole, marker, delimiter) => tiles.get(marker)?.tail === delimiter ? marker : whole);
      }
      return { block, translated };
    });
  const fit = (row, scale) => fitTranslation(row.block, row.translated, lines, width, height, measure, protectedLines, artwork, scale, tiles);
  for (const row of ready) row.layout = fit(row, 1);
  if (ready.some(row => !row.layout)) {
    for (const row of ready) if (row.layout) row.layout = fit(row, .96) || row.layout;
  }
  const occupied = [...pinned];
  const placed = new Set();
  const reserve = layout => occupied.push(...layout.covers.map(box => ({ left: box.left, top: box.top,
    right: box.left + box.width, bottom: box.top + box.height })));
  for (const row of ready) if (row.layout) reserve(row.layout);
  for (const { block, translated, layout: standard } of ready) {
    const review = partial.has(block.id);
    const layout = standard || compactTranslation(block, translated, lines, width, height, measure, artwork, occupied, tiles);
    if (!layout) {
      overflow.push(block.id);
      appendDetails(fragment, block, width, height, () => onDetails(block.id), review);
      continue;
    }
    if (!standard) reserve(layout);
    if (layout.runs.length || layout.scroll) placed.add(block.id);
    for (const box of layout.covers) {
      const mask = document.createElement('span');
      mask.className = 'translation-cover';
      mask.dataset.blockId = block.id;
      mask.style.cssText = `left:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px`;
      mask.style.backgroundColor = sampleBackground(block.x - block.fontSize * .55, box.top + box.height / 2);
      background.append(mask);
    }
    for (const run of layout.runs) {
      const line = document.createElement('span');
      line.className = run.justify ? 'translated-line justified' : 'translated-line';
      if (review) line.classList.add('translation-review-text');
      if (layout.compact) line.classList.add('translation-compact');
      line.dataset.blockId = block.id;
      if (block.role === 'section-heading' && run === layout.runs[0]) {
        line.setAttribute('role', 'heading');
        line.setAttribute('aria-level', '3');
        line.setAttribute('aria-label', translated);
      }
      const rightPadding = Math.max(0, run.width - run.inset - run.textWidth);
      line.style.cssText = `left:${run.left}px;top:${run.top}px;width:${run.width}px;height:${run.height}px;font-size:${layout.fontSize}px;font-family:${layout.family};font-weight:${layout.fontWeight}`;
      const value = document.createElement('span');
      value.className = 'translated-value';
      value.style.left = `${run.inset}px`;
      value.style.right = `${rightPadding}px`;
      appendNotation(value, run.text, tiles, layout.fontSize);
      line.append(value);
      fragment.append(line);
    }
    if (layout.scroll) {
      const { left, top, width: boxWidth, height: boxHeight } = layout.scroll;
      const box = document.createElement('div');
      box.className = 'translated-line translation-compact translation-compact-scroll';
      box.dataset.blockId = block.id;
      box.tabIndex = 0;
      box.setAttribute('aria-label', '문단 번역');
      box.style.cssText = `left:${left}px;top:${top}px;width:${boxWidth}px;height:${boxHeight}px;font-size:${layout.fontSize}px;font-family:${layout.family};font-weight:${layout.fontWeight}`;
      appendNotation(box, translated, tiles, layout.fontSize);
      fragment.append(box);
    }
    if (review) appendDetails(fragment, block, width, height, () => onDetails(block.id), true);
  }
  // Keep the old column's source visible until the relocated sentence is
  // actually readable in the next column.
  for (const { block } of ready) {
    if (!block.columnTailAt || placed.has(block.columnTailAt)) continue;
    for (const node of [...background.children, ...fragment.children]) {
      if (node.dataset.blockId === block.id) node.remove();
    }
    overflow.push(block.id);
  }
  layer.replaceChildren(background, fragment);
  return overflow;
}

export function appendDetails(fragment, block, width, height, onClick, review) {
  const first = block.lines?.[0] || block;
  const button = fragment.ownerDocument.createElement('button');
  button.type = 'button';
  button.className = 'translation-details';
  button.dataset.blockId = block.id;
  button.title = review ? '추가 확인 · 원문과 대조' : '문단 번역 보기';
  button.setAttribute('aria-label', button.title);
  const left = Math.max(0, first.x), top = Math.max(0, first.top);
  if (review) {
    button.classList.add('translation-review-mark');
    button.textContent = '?';
    // A translated paragraph can use the column edge even when the first
    // source line is indented. Keep the review button outside that text.
    const margin = Math.min(left, ...(block.lines || []).map(line => line.x));
    button.style.cssText = `left:${Math.max(0, margin - 15)}px;top:${top}px`;
  } else {
    button.style.cssText = `left:${left}px;top:${top}px;width:${Math.min(width, first.x + first.width) - left}px;height:${Math.min(height, first.bottom) - top}px`;
  }
  button.onclick = onClick;
  fragment.append(button);
}
