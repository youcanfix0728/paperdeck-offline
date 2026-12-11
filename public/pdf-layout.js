import { inlinePieceTokens, joinPdfTokens, repairInlineNotation, keepWrappedHyphen } from './pdf-inline.js';

const sectionHeading = /^(?:(?:\d+(?:\.\d+)*)[.\s|│]+)?(?:abstract|author summary|introduction|background|(?:materials and )?methods|results(?: and discussion)?|discussion|conclusions?|limitations?|mechanistic study|nomenclature|model equations|statistical analysis)\s*[:.]?$/i;
const brokenLigatures = [
  [/\b(fi)\s+(?=rst\b|nal\w*\b|ltration\b|lters?\b|ve\b)/gi, '$1'],
  [/\b(in)\s+(fl)\s+(?=uenc\w*\b|ammat\w*\b)/gi, '$1$2'],
  [/\b(ef|in)\s+(fl)\s+(?=ux\b)/gi, '$1$2'],
  [/\b(ef)\s+(fi)\s+(?=cac\w*\b|cien\w*\b)/gi, '$1$2'],
  [/\b(speci|signi|identi|classi|modi|veri|quanti|quali|certi|insuf|suf)\s+(fi)\s+(?=\w)/gi, '$1$2'],
  [/\b(pro|bio|micro)\s+(fi)\s+(?=les?\b|lm\w*\b)/gi, '$1$2'],
  [/\b(fi)\s+(?=t(?:s|ted|ting)?\b)/gi, '$1'],
];

function repairLigatures(text) {
  for (const [pattern, replacement] of brokenLigatures) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

function numberedSmallCapsHeading(pieces, height) {
  if (!/^\d+(?:\.\d+)*[.)]?$/.test(pieces[0].text) ||
    !pieces.slice(1).every(piece => /^[A-Z0-9\s.,:()&–-]+$/.test(piece.text))) return null;
  const small = piece => piece.height >= height * .7 && piece.height <= height * .86;
  if (!pieces.slice(1).some(piece => small(piece) && /^[A-Z]{2,}$/.test(piece.text))) return null;
  let text = pieces[0].text;
  for (let i = 1; i < pieces.length; i++) {
    const piece = pieces[i], previous = pieces[i - 1];
    const gap = piece.x - previous.x - previous.width;
    const joinsWord = i > 1 && gap < height * .13 && (small(piece) || small(previous));
    text += (joinsWord ? '' : ' ') + (small(piece) ? piece.text.toLowerCase() : piece.text);
  }
  return text;
}

// A locator can box just the small index (e.g. "last") rather than
// the whole expression. Bind compact scripts to an adjacent prose run before
// assigning image IDs, so a token like AUC_{PXM...} can never be constructed.
export function attachProseIndices(pieces) {
  const consumed = new Set();
  for (const small of pieces) {
    if (!/^(?:[A-Z][A-Z0-9]{1,7}|last|max|min|inf|[0-9]{1,2}\/[0-9]{1,2})$/u.test(small.text)) continue;
    const choices = pieces.filter(base => {
      const em = base.height, dx = small.x - base.x - base.width, dy = small.y - base.y;
      if (consumed.has(base) || small.height > .81 * em || dx < -.1 * em || dx > .16 * em ||
          dy < .18 * em || dy > .48 * em) return false;
      return /(?:^|[^A-Za-z0-9])(?:[A-Z][A-Z0-9]{1,9}|[A-Za-z])$/u.test(base.text);
    });
    if (choices.length !== 1) continue;
    const base = choices[0], edge = small.x + small.width;
    const next = pieces.find(p => Math.abs(p.y - base.y) < base.height * .1 &&
      p.x >= edge - base.height * .12 && p.x <= edge + base.height * .52);
    // A lowered text label in a graph or the next column has no surrounding
    // sentence. Likewise, leave display equations to the normal math path.
    if (!next || !/[a-z]{3,}/u.test(base.text + ' ' + next.text) ||
        !/(?:[a-z]{3,}\s+|[a-z]{3,}[.,])/.test(base.text + ' ' + next.text)) continue;
    base.text += '_{' + small.text + '}';
    base.width = edge - base.x;
    base.descent = Math.max(base.descent, (small.y + small.height * small.descent - base.y) / base.height);
    base.boundIndex = true;
    consumed.add(small);
  }
  return pieces.filter(p => !consumed.has(p));
}

function pinDetectedMath(pieces, regions, viewport, formulas) {
  const claimed = new Set();
  const synthetic = [];
  const boxes = regions.map(({ box, ...region }) => {
    const [left, top, right, bottom] = box.map((edge, i) => edge * (i % 2 ? viewport.height : viewport.width));
    return { ...region, left, top, right, bottom };
  });
  const body = boxes.filter(box => box.score >= .8 && /^(?:text|content|abstract)$/.test(box.role));
  const display = boxes.filter(box => box.role === 'display_formula' && box.score >= .65);
  for (const piece of pieces) {
    const comparison = /^[Α-Ωα-ωϑϕϵ]\s*[<>≥≤]\s*([-−]?\d+(?:\.\d+)?)?$/u.exec(piece.text);
    if (!comparison) continue;
    const edge = piece.x + piece.width;
    const operand = comparison[1] ? piece : pieces.find(next => /^[-−]?\d+(?:\.\d+)?$/u.test(next.text) &&
      Math.abs(piece.y - next.y) <= piece.height * .14 && next.x >= edge - .3 && next.x - edge <= piece.height * .55);
    if (operand) boxes.push({ role: 'inline_formula', score: 1, left: piece.x - .3,
      top: piece.y - piece.height * .78, right: operand.x + operand.width + .3, bottom: piece.y + piece.height * .16 });
  }
  // Small equalities (x = xᵢ) fluctuate around the detector threshold.
  // PDF.js can flatten an indexed operand to two letters. Keep the original
  // ink instead of guessing which letter was a subscript.
  for (const eq of pieces.filter(p => p.text === '=')) {
    const em = eq.height;
    const adjacent = pieces.filter(p => Math.abs(p.y - eq.y) <= em * .13 &&
      p.x >= eq.x - em * 1.8 && p.x < eq.x + eq.width + em * .55).sort((a,b) => a.x-b.x);
    const i = adjacent.indexOf(eq), lhs = adjacent[i-1], rhs = adjacent[i+1];
    if (!lhs || !rhs || !/^[A-Za-zα-ω]$/u.test(lhs.text) || !/^[A-Za-zα-ω][a-z0-9]$/u.test(rhs.text) ||
        eq.x - lhs.x - lhs.width > em * .5 || rhs.x - eq.x - eq.width > em * .5) continue;
    const end = rhs.x + rhs.width;
    if (!pieces.some(p => Math.abs(p.y - eq.y) < em * .13 && p.x >= end - em * .08 &&
      p.x < end + em * .54 && /^[,;.)]\s*[A-Za-z]{3}/.test(p.text))) continue;
    boxes.unshift({role:'inline_formula',score:1,left:lhs.x-.08,right:end+.08,
      top:eq.y-em*.84,bottom:eq.y+em*.29});
  }
  // Protect a complete inline vector assignment even if the detector
  // found only its neighbour. Require a matched bracket, a sequence of
  // components and prose on both sides of the same baseline.
  for (const eq of pieces.filter(p => /^=\s*\[$/.test(p.text))) {
    const em = eq.height;
    const row = pieces.filter(p => Math.abs(p.y - eq.y) < .55 * em).sort((a,b) => a.x - b.x);
    const i = row.indexOf(eq), variable = row[i-1];
    if (!variable || !/^[A-Za-zΑ-Ωα-ω]$/.test(variable.text) || eq.x - variable.x - variable.width > .65 * em) continue;
    const j = row.findIndex((p,k) => k > i && p.text === ']');
    if (j < i+6 || row.slice(i+1,j).filter(p => p.text === ',').length < 2 ||
        row.slice(i+1,j).some(p => /[a-zA-Z]{3}/.test(p.text))) continue;
    const end = /^[T⊤]$/.test(row[j+1]?.text) && row[j+1].y < eq.y ? j+1 : j;
    const prev = row[i-2], next = row[end+1];
    if (!prev || !next || !/[a-z]{3}/i.test(prev.text) || !/[a-z]{3}/i.test(next.text) ||
        variable.x - prev.x - prev.width > em || next.x - row[end].x - row[end].width > em) continue;
    boxes.unshift({role:'inline_formula', score:1, left:variable.x - .08,
      right:row[end].x + row[end].width + .08, top:eq.y - em*.96, bottom:eq.y + em*.32});
  }
  for (const box of boxes) {
    if (box.role !== 'inline_formula' || box.score < .60) continue;
    const cy = (box.top + box.bottom) / 2;
    if ([...formulas.values()].some(({ box: [left, top, right, bottom] }) => cy >= top && cy <= bottom &&
      Math.min(right, box.right) - Math.max(left, box.left) >= (box.right - box.left) * .5)) continue;
    if (!body.some(area => cy >= area.top && cy <= area.bottom && box.left >= area.left - 4 && box.right <= area.right + 4) ||
        display.some(area => cy >= area.top && cy <= area.bottom && area.right > box.left && area.left < box.right)) continue;
    const glyphs = pieces.filter(piece => {
      const ink = Math.min(box.right, piece.x + piece.width) - Math.max(box.left, piece.x);
      const greek = /^[Α-Ωα-ωϑϕϵ]$/u.test(piece.text);
      const center = piece.y - piece.height * .3;
      return !claimed.has(piece) && center >= box.top - .65 && center <= box.bottom + .65 &&
        ink >= piece.width * (greek ? .60 : .77);
    });
    if (!glyphs.length || glyphs.some(piece => piece.boundIndex)) continue;
    // A closing delimiter for the surrounding sentence belongs outside the atom.
    const closing = glyphs.filter(piece => /^[)\]]$/.test(piece.text));
    if (closing.length && glyphs.length > closing.length && !glyphs.some(piece => /[([]/.test(piece.text))) {
      for (const piece of closing) glyphs.splice(glyphs.indexOf(piece), 1);
    }
    const base = glyphs.reduce((a, b) => a.height > b.height ? a : b);
    const lexical = glyphs.map(piece => piece.text).join('');
    // Leave isolated bases and operators to normal line reconstruction.
    // A model box can contain just the base of a subscripted variable.
    if (/^(?:[A-Za-zΑ-Ωα-ω]{1,3}|[=<>≤≥+−-])$/u.test(lexical.normalize('NFKC'))) continue;
    for (const [open, close] of [['[', ']'], ['(', ')']]) {
      if (lexical.split(open).length <= lexical.split(close).length) continue;
      const edge = Math.max(...glyphs.map(piece => piece.x + piece.width));
      const delimiter = pieces.find(piece => !claimed.has(piece) && !glyphs.includes(piece) && piece.text === close &&
        Math.abs(piece.y - base.y) <= base.height * .18 && Math.abs(piece.x - edge) <= base.height * .23);
      if (delimiter) glyphs.push(delimiter);
    }
    // An inline atom must share a baseline with nearby prose. This excludes
    // labels and display math even if their model boxes overlap body text.
    if (!pieces.some(piece => !glyphs.includes(piece) && /[A-Za-z]{3}/.test(piece.text) &&
      Math.abs(piece.y - base.y) < base.height * .20 && piece.x < box.right + base.height * 14 &&
      piece.x + piece.width > box.left - base.height * 14)) continue;
    const left = Math.max(0, Math.min(...glyphs.map(piece => piece.x)) - .12);
    const right = Math.min(viewport.width, Math.max(...glyphs.map(piece => piece.x + piece.width)) + .15);
    const text = `PXM${String(formulas.size + 1).padStart(4, '0')}`;
    const top = Math.min(box.top, ...glyphs.map(piece => piece.y - piece.height * .77));
    const bottom = Math.max(box.bottom, ...glyphs.map(piece => piece.y + piece.height * .18));
    const bounds = [left, Math.max(0, top), right, Math.min(viewport.height, bottom)];
    // A fused closing glyph remains in the raster tile but its delimiter
    // also has to reach the translator as sentence punctuation.
    const tail = /^[^()[\]]+[)\]]$/.test(lexical) ? lexical.at(-1) : '';
    formulas.set(text, { box: bounds, glyphs: [bounds], alt: glyphs.map(piece => piece.text).join(' '), tail });
    synthetic.push({ ...base, text: text + tail, x: left, width: right - left, rowY: base.y,
      ascent: Math.max(base.ascent, (base.y - bounds[1]) / base.height),
      descent: Math.max(base.descent, (bounds[3] - base.y) / base.height), formula: true });
    glyphs.forEach(piece => claimed.add(piece));
  }
  return pieces.filter(piece => !claimed.has(piece)).concat(synthetic);
}

// Some PDFs typeset the unit after a prose measurement as a small stacked fraction.
// Attach its two glyph runs before the baseline grouper makes three separate rows.
function attachStackedUnits(pieces) {
  const units = pieces.filter(piece => /^(?:[kmunpµμ]?(?:g|L|l|mol)|kg|dL|h|min|s|day)$/u.test(piece.text));
  if (units.length < 2) return pieces;
  const consumed = new Set();
  for (const value of pieces) {
    if (!/(?:^|\s|\()[-−+]?\d+(?:[.,]\d+)?$/u.test(value.text)) continue;
    const em = value.height, edge = value.x + value.width;
    const nearby = units.filter(unit => !consumed.has(unit) && unit.height <= .86 * em &&
      unit.height >= .48 * em && unit.x >= edge - .05 * em && unit.x <= edge + .85 * em);
    const above = nearby.filter(unit => value.y - unit.y >= .17 * em && value.y - unit.y <= .73 * em);
    const below = nearby.filter(unit => unit.y - value.y >= .14 * em && unit.y - value.y <= .68 * em);
    if (above.length !== 1 || below.length !== 1) continue;
    const [num] = above, [den] = below;
    if (Math.abs(num.x + num.width / 2 - den.x - den.width / 2) > .24 * em ||
        Math.abs(num.height - den.height) > .14 * em) continue;
    // A script or another variable touching either unit belongs to a more
    // complex expression; collapsing only two glyphs would change its meaning.
    const right = Math.max(num.x + num.width, den.x + den.width);
    if (pieces.some(piece => piece !== num && piece !== den && piece !== value &&
        piece.x >= edge - .05 * em && piece.x < right + .22 * em &&
        piece.y >= num.y - .55 * em && piece.y <= den.y + .2 * em &&
        /[\p{L}\p{N}+*/−=]/u.test(piece.text))) continue;
    const prose = piece => /[a-z]{3,}\s+[a-z]{2,}/iu.test(piece.text);
    if (!prose(value) && !pieces.some(piece => prose(piece) && Math.abs(piece.y - value.y) < .15 * em &&
        piece.x < edge + 5 * em && piece.x + piece.width > value.x - 5 * em)) continue;
    value.text += ' ' + num.text + '/' + den.text;
    value.width = right - value.x;
    value.ascent = Math.max(value.ascent, (value.y - num.y + num.height * num.ascent) / em);
    value.descent = Math.max(value.descent, (den.y - value.y + den.height * den.descent) / em);
    consumed.add(num);
    consumed.add(den);
  }
  return pieces.filter(piece => !consumed.has(piece));
}

// Identify a real column gap wherever it falls on the page. A single large
// word space inside justified prose is insufficient evidence for a column.
function columnBoundary(pieces, regions, {width, height}) {
  const boxes = regions.filter(r => r.score >= .83 && /^(?:abstract|content|text|paragraph_title|footnote)$/u.test(r.role))
    .map(({box:[l,t,r,b]}) => ({l:l*width, t:t*height, r:r*width, b:b*height}));
  const owners = new Map();
  const owner = p => {
    if (owners.has(p)) return owners.get(p);
    const cy = p.y - p.height * .4;
    const hits = boxes.filter(b => cy >= b.t && cy <= b.b &&
      Math.min(b.r, p.x + p.width) - Math.max(b.l, p.x) >= p.width * .82);
    const best = hits.sort((a,b) => a.r-a.l - (b.r-b.l))[0];
    owners.set(p, best);
    return best;
  };
  const wide = pieces.filter(p => p.width >= width * .105 && /[A-Za-z]{2,}\s+[A-Za-z]{2}/u.test(p.text));
  return (left, right, first, gap) => {
    const em = Math.max(left.height, right.height);
    if (gap < .48 * em || right.x < width * .16 || right.x > width * .86) return false;
    const a = owner(left), b = owner(right);
    if (a && b) {
      if (a === b) return false;
      if (a.r <= b.l + .22 * em && a.r-a.l > width * .085 && b.r-b.l > width * .085) return true;
    }
    if (gap < .70 * em || left.x+left.width-first.x < width * .105 || right.width < width * .105) return false;
    // With no model boxes, require repeated aligned prose on BOTH sides,
    // at different baselines near the gap. A prose run crossing the proposed
    // boundary in this band contradicts a gutter.
    const cut = right.x - gap / 2;
    const neighbors = wide.filter(p => Math.abs(p.y-right.y) <= 7*em && Math.abs(p.y-right.y) > .45*em);
    if (neighbors.some(p => p.x < cut - em && p.x + p.width > cut + em)) return false;
    const repeated = x => {
      const ys = [];
      for (const p of neighbors) if (Math.abs(p.x-x) < .48*em && !ys.some(y => Math.abs(y-p.y)<.6*em)) ys.push(p.y);
      return ys.length >= 3;
    };
    return repeated(first.x) && repeated(right.x);
  };
}

// PDF.js text coordinates are viewport coordinates. Keep geometry and reading
// order separate so two columns sharing a baseline are never joined together.
export function extractLines(items, page, viewport, transform, styles = {}, regions = [], formulas = new Map(), captureInlineMath = true) {
  let pieces = [];
  for (const item of items) {
    const text = item.str?.trim().replace(/[\uFB00-\uFB06]/gu, glyph => glyph.normalize('NFKC'));
    if (!text) continue;
    const t = transform(viewport.transform, item.transform);
    const height = Math.max(5, Math.hypot(t[2], t[3]));
    // Rotated marginal notes do not belong to horizontal paragraphs.
    if (Math.abs(t[1]) > Math.abs(t[0]) * .5) continue;
    const font = styles[item.fontName];
    pieces.push({
      text, x: t[4], y: t[5], height, width: Math.max(1, item.width * viewport.scale),
      ascent: Math.max(.91, Math.min(font?.ascent || 0, 1.1)),
      descent: Math.max(.26, Math.min(-(font?.descent || 0), .4)),
      serif: /(^|,\s*)serif\b/i.test(font?.fontFamily || ''),
      bold: Boolean(item.bold), leadingSpace: /^\s/u.test(item.str), trailingSpace: /\s$/u.test(item.str),
      repaired: item.repaired === true,
    });
  }
  pieces = attachProseIndices(pieces);
  if (captureInlineMath && regions.some(region => region.role === 'inline_formula')) {
    pieces = pinDetectedMath(pieces, regions, viewport, formulas);
  }
  pieces = attachStackedUnits(pieces);
  const body = regions.filter(region => region.score >= .9 && /^(?:text|content|abstract)$/.test(region.role));
  const words = /[A-Za-z]{2,}.*[A-Za-z]{2,}/;
  // Join superscript letter labels to the adjacent baseline run. The visible
  // glyph box stays at its original y; only its reading-order row moves.
  const byX = [...pieces].sort((a, b) => a.x - b.x);
  for (const [index, piece] of byX.entries()) {
    // Statistics may occupy a numeric line with almost no prose. Attach the
    // exponent while glyph coordinates still share the same coordinate system.
    // A reference after an author/name is not a statistic. For ambiguous I/R/H
    // require either statistical punctuation on the right or explicit context.
    if (/^[23]$/u.test(piece.text)) {
      const near = byX.filter(base => {
        if (base === piece || base.formula || piece.formula) return false;
        const em = base.height, gap = piece.x - base.x - base.width, dy = base.y - piece.y;
        return gap >= -.12 * em && gap <= .22 * em && dy >= .16 * em && dy <= .73 * em &&
          piece.height <= .85 * em && /(?:^|[^\p{L}\d])(?:I|R|r|H|χ|η|τ)$/u.test(base.text);
      });
      if (near.length === 1) {
        const base = near[0], em = base.height, end = piece.x + piece.width;
        const right = byX.find(p => p !== piece && p.x >= end - em * .12 && p.x <= end + em * .65 &&
          Math.abs(p.y - base.y) < em * .19 && /^(?:[=<>≤≥:]|statistic\b|test\b|values?\b)/iu.test(p.text));
        const label = /\b(?:group|stage|class|type|phase|part|appendix|arm|figure|table)\s+I$/iu.test(base.text);
        if (!label && (right || /(?:heterogeneity|coefficient|statistic|variance|95\s*%\s*CI)/iu.test(base.text))) {
          piece.rowY = base.y;
          piece.script = piece.text === '2' ? '²' : '³';
          continue;
        }
      }
    }
    const script = /^([A-Z]{2,8})(\d{1,3})?$/u.exec(piece.text);
    if (!script || piece.bold) continue;
    for (let i = index - 1; i >= 0; i--) {
      const base = byX[i];
      const gap = piece.x - base.x - base.width;
      const dy = base.y - piece.y;
      if (gap < -base.height * .15 || gap > base.height * .21 || !/\b[A-Z][A-Z0-9]{1,15}$/u.test(base.text) ||
          piece.height > base.height * .82 || dy < base.height * .19 || dy > base.height * .7) continue;
      piece.rowY = base.y;
      piece.script = `^{${script[1]}}${script[2] ? `[${script[2]}]` : ''}`;
      break;
    }
  }
  const rows = [];
  const rowY = piece => piece.rowY ?? piece.y;
  for (const piece of pieces.sort((a, b) => rowY(a) - rowY(b) || a.x - b.x)) {
    // A nearby touching run gives stronger evidence than a baseline set
    // by glyphs in a different column.
    const touching = words.test(piece.text) && rows.find(candidate => candidate.pieces.some(peer => {
        const gap = Math.max(piece.x, peer.x) - Math.min(piece.x + piece.width, peer.x + peer.width);
        return words.test(peer.text) && gap >= -1 && gap <= peer.height * .55 &&
          Math.abs(peer.y - piece.y) <= peer.height * .28 &&
          piece.height >= peer.height * .64 && piece.height <= peer.height * 1.15;
    }));
    let row = touching || rows.find(candidate =>
      Math.abs(candidate.y - rowY(piece)) < Math.max(2, Math.min(candidate.height, piece.height) * .35));
    if (!row) { row = { y: rowY(piece), height: piece.height, pieces: [] }; rows.push(row); }
    row.pieces.push(piece);
  }
  const lines = [];
  const distinctColumns = columnBoundary(pieces, regions, viewport);
  for (const row of rows) {
    const sorted = row.pieces.sort((a, b) => a.x - b.x);
    let group = [];
    const flush = () => {
      if (!group.length) return;
      const x = Math.min(...group.map((p) => p.x));
      const right = Math.max(...group.map((p) => p.x + p.width));
      const height = Math.max(...group.map((p) => p.height));
      const font = group.reduce((best, piece) => piece.width > best.width ? piece : best);
      const top = Math.min(...group.map((p) => p.y - p.height * p.ascent));
      const bottom = Math.max(...group.map((p) => p.y + p.height * p.descent));
      const heading = numberedSmallCapsHeading(group, height);
      const alphabetic = group.filter(piece => /[A-Za-z]{2}/u.test(piece.text) && !piece.script && !piece.formula);
      const bold = alphabetic.length > 0 && alphabetic.every(piece => piece.bold);
      lines.push({ x, y: group.length === sorted.length ? row.y : rowY(font), baseline: font.y, width: right - x, height, top, bottom, serif: font.serif, bold, page, pieces: group,
        repaired: heading !== null || group.some((piece) => piece.repaired),
        text: repairLigatures((heading || joinPdfTokens(inlinePieceTokens(group, font.y, height))).replace(/\s+/g, ' ')) });
      group = [];
    };
    for (const piece of sorted) {
      const previous = group[group.length - 1];
      const gap = previous ? piece.x - (previous.x + previous.width) : 0;
      const crossesGutter = previous && piece.x <= viewport.width * .55 &&
        previous.x + previous.width < viewport.width * .5 && piece.x >= viewport.width * .5 &&
        gap > piece.height * .48;
      // Extensible math glyphs may be encoded as control characters and
      // share a baseline with prose. Keep their source ink as its own region.
      const isolatedGlyph = hasUnreadableText(piece.text) &&
        !/[\p{L}\p{N}]/u.test(piece.text) && piece.width < piece.height * 1.9;
      // Justified prose can have unusually wide spaces after a raised
      // citation. Keep a short sentence opener with its baseline row.
      const sentenceOpener = previous && /[.!?]$/.test(previous.text) &&
        /^(?:To|In|As|If|It|A|An|The)(?:\s+(?:the|this|that|these|those))?$/u.test(piece.text) &&
        Math.abs(piece.y - previous.y) < piece.height * .08 &&
        Math.abs(piece.height - previous.height) < piece.height * .12 &&
        gap < piece.height * 3;
      const gapLimit = Math.max(piece.height * 1.35, viewport.width * .016);
      const justifiedProse = previous && gap > gapLimit && gap <= piece.height * 2.7 &&
        group.some(segment => /[A-Za-z]{2,}/.test(segment.text)) && /[A-Za-z]{2,}/.test(piece.text) &&
        body.some(({ box: [left, top, right, bottom] }) => {
          const centerY = (piece.y - piece.height * .4) / viewport.height;
          return centerY >= top && centerY <= bottom && previous.x >= left * viewport.width - 2 &&
            piece.x + piece.width <= right * viewport.width + 2;
        });
      if (isolatedGlyph || crossesGutter || (previous && distinctColumns(previous, piece, group[0], gap)) ||
          (previous && !sentenceOpener && !justifiedProse && gap > gapLimit)) flush();
      group.push(piece);
      if (isolatedGlyph) flush();
    }
    flush();
  }
  return lines.sort((a, b) => a.y - b.y || a.x - b.x).map((line, index) => ({ ...line, id: `p${page}-l${index}` }));
}

export const isSectionSampleSize = text => /^section\s+\d+(?:\.\d+)*\s*\(\s*n\s*=\s*\d+\s*\)\s*\.?$/i.test(text.trim());

const indexedPkOperand = String.raw`(?:KaAP|KpPR|PR|fu|CL(?:int|hep)|Vmax|kcat)(?:[A-Z]{1,8}|[a-z]|org|ine|cel|vas)?(?:,[A-Za-z]+)*,?`;
const pkOperandOnly = new RegExp(String.raw`^${indexedPkOperand}(?:\s*\(\d+\))?$`);
const encodedPkProduct = new RegExp(String.raw`^${indexedPkOperand}\s+5\s+${indexedPkOperand}$`);
const detachedPkIndices = /^(?:int|[A-Z])(?:\s*,\s*(?:[A-Z]|[a-z]{1,4})){2,4}$/u;

export function isFormula(text) {
  const compact = text.trim();
  if (isSectionSampleSize(compact)) return false;
  // A closing statistical parenthesis can continue from the previous line
  // or end just before the next sentence. A standalone P-value is still math.
  if (/\bp\s*[=<>≤≥]\s*(?:\d*\.\d+|\d+)\s*\)/i.test(compact) &&
      (/\b(?:compared (?:with|to)|higher than|lower than)\b/i.test(compact) ||
       /\)\.\s+[A-Z][a-z]{2,}\b/.test(compact) && /±|\bCI\b/.test(compact))) return false;
  const letters = (compact.match(/[A-Za-z]/g) || []).length;
  const hasOperator = /[=∑∫√≈≤≥×÷¼½¾]|(?:^|\s)[+−](?=\s|$)/.test(compact);
  const controlOperators = (compact.match(/[\x00-\x08\x0b-\x1f]/g) || []).length;
  const words = (compact.match(/\b[a-z]{3,}\b/gi) || []).length;
  if (words >= 3 && /\b(?:is|are|was|were|denotes?|represents?|increased?|decreased?)\s+(?=[+−–-]?\s*[.\d])/i.test(compact)) return false;
  if (/^where\b.+\b(?:is|are|denotes?|represents?)\b/i.test(compact) && words >= 3) return false;
  if (/(?:^|,)\s*[A-Za-z][A-Za-z -]{2,24}:\s*[A-Za-z][A-Za-z0-9]{0,5}\s*=\s*[-+−]?\d/u.test(compact) &&
      (compact.match(/=\s*[-+−]?\d/gu) || []).length >= 2) return false;
  const inlineVariables = /^(?:\s*(?:[A-Za-z][A-Za-z0-9]*)?\s*_\s*[A-Za-z0-9]+(?:\s*_\s*[A-Za-z0-9]+)*\s*[,().⋅·]?\s*){1,5}$/u;
  const mathFont = /[\u{1d400}-\u{1d7ff}]/u.test(compact) && words < 2;
  const unreadableNotation = hasUnreadableText(compact) && /^[\s\p{L}_()\uFFFD\x00-\x1f]{1,32}$/u.test(compact) &&
    /(?:observed|predicted)\s*_\s*[a-z]\b/i.test(compact);
  const detachedOperand = /^[A-Z][A-Za-z0-9]?\s+(?:[A-Za-z0-9]+\s*_\s*)+[A-Za-z0-9]+$/u.test(compact);
  const multiplicationFragment = (compact.match(/[∗×⋅]/gu) || []).length >= 2 &&
    letters < 34 && !/[.!?]$/.test(compact) && !/\b(?:is|are|was|were|and|with|for|from|the)\b/i.test(compact);
  const splitProduct = /^(?:[A-Za-z]{1,5}_\{[\w,]+\}|\[[A-Z]+\][a-zA-Z]+)(?:\s+J_\{\w+\})?\s*∗\s*(?:[A-Za-z]{1,11}|\(\s*[A-Z])$/u.test(compact) ||
    /^[A-Z]{2,3}\s+[A-Za-z]_\{\w+\}\s*∗\s*[A-Za-z]{1,11}$/u.test(compact);
  return !compact || mathFont || unreadableNotation ||
    detachedOperand || multiplicationFragment || splitProduct || (compact !== 'fu' && pkOperandOnly.test(compact)) ||
    encodedPkProduct.test(compact) || detachedPkIndices.test(compact) ||
    inlineVariables.test(compact) || /^(?:\d+\s*[-–]\s*inf|(?:t?max|min)\s+\d+\s*\/\s*\d+)$/i.test(compact) ||
    (controlOperators >= 2 && (words < 7 || controlOperators >= words)) ||
    (hasOperator && letters < 30) || /^\([A-Z]?\d+[a-z]?\)$/i.test(compact) ||
    /^[\d\s.,:%±+−×÷()[\]\/μ–-]+$/.test(compact);
}

export function hasUnreadableText(text) {
  return /[\x00-\x08\x0b-\x1f\x7f\ufffd]/u.test(text);
}

export function paragraphsFromLines(lines, pageWidth, protectedLines = new Map(), regions = [], modelOwners = new Map()) {
  const wrappedHyphen = /[A-Za-z]\s*[-\u2010\u2011\u00ad]$/;
  const paragraphs = regions.map(({ role, lines: group, displayLines, text }) =>
    ({ role, page: group[0].page, x: group[0].x, lines: group, displayLines, text }));
  const assigned = new Set(regions.flatMap(region => region.lines.map(line => line.id)));
  const differentRegion = (a, b) => {
    const first = modelOwners.get(a.id);
    const second = modelOwners.get(b.id);
    return first && second && first !== second;
  };
  const bodyBelow = heading => lines.some(line => !line.bold && !protectedLines.has(line.id) &&
    Math.abs(line.x - heading.x) <= heading.height * 2 && line.y > heading.y &&
    line.y - heading.y <= heading.height * 4.1 && /\b[A-Za-z]{3,}\b.*\b[A-Za-z]{3,}\b/u.test(line.text));
  const boldHeading = line => line.bold && line.text.length <= 145 &&
    /[A-Za-z]{3}/u.test(line.text) && !/[.!?]$|^(?:Fig(?:ure)?\.?|Table)\s+\d|^https?:/iu.test(line.text);
  for (const heading of lines) {
    if (assigned.has(heading.id) || protectedLines.has(heading.id)) continue;
    const known = sectionHeading.test(heading.text) ||
      /^(?:what did the researchers (?:do|find)|why was this study done|what do these findings mean)\?$/i.test(heading.text);
    if (!known && !(boldHeading(heading) && bodyBelow(heading))) continue;
    const group = [heading];
    if (!known) for (const next of lines) {
      const last = group.at(-1);
      if (next.y <= last.y || next.y - last.y > heading.height * 1.37 ||
          Math.abs(next.x - heading.x) > heading.height * .6 || protectedLines.has(next.id) ||
          assigned.has(next.id) || differentRegion(heading, next) || sectionHeading.test(next.text) || !boldHeading(next)) continue;
      group.push(next);
    }
    for (const line of group) assigned.add(line.id);
    paragraphs.push({ role: 'section-heading', page: heading.page, x: heading.x, lines: group });
  }
  for (const heading of lines.filter(line => /^Appendix\s+[IVXLCDM]+\s*:/i.test(line.text) && !protectedLines.has(line.id))) {
    const group = [heading];
    const center = heading.x + heading.width / 2;
    for (const line of lines) {
      const last = group.at(-1);
      if (line.y > last.y && line.y - last.y <= heading.height * 1.4 &&
          Math.abs(line.x + line.width / 2 - center) <= heading.height * .6 &&
          Math.abs(line.height - heading.height) <= heading.height * .1 && !protectedLines.has(line.id)) group.push(line);
    }
    for (const line of group) assigned.add(line.id);
    paragraphs.push({ role: 'section-heading', page: heading.page, x: heading.x, lines: group });
  }
  const { inlineRows, attached } = repairInlineNotation(lines.filter(line => !assigned.has(line.id)), protectedLines);
  // Keep comparable left edges in a column and attach only adjacent lines.
  for (const line of [...lines].sort((a, b) => a.y - b.y || a.x - b.x)) {
    if (assigned.has(line.id) || attached.has(line.id) || protectedLines.has(line.id)) continue;
    const readingRow = inlineRows.get(line.id) || line;
    if ((!line.continuesStatistic && isFormula(readingRow.text)) || readingRow.text.length < 4) continue;
    if (sectionHeading.test(line.text) || hasUnreadableText(line.text)) {
      paragraphs.push({ role: sectionHeading.test(line.text) ? 'section-heading' : 'unreadable-text',
        page: line.page, x: line.x, lines: [line] });
      continue;
    }
    let best = null;
    for (const paragraph of paragraphs) {
      if (paragraph.role) continue;
      const prev = paragraph.lines[paragraph.lines.length - 1];
      const dy = line.y - prev.y;
      const wrapsWord = wrappedHyphen.test(prev.text) && /^[a-z]{2}/.test(readingRow.text) &&
        Math.abs(line.x - prev.x) <= prev.height * .45 && dy > 0 && dy < prev.height * 1.5;
      if (!wrapsWord && (differentRegion(line, prev) || differentRegion(line, paragraph.lines[0]))) continue;
      const compatibleX = Math.abs(line.x - paragraph.x) < Math.max(line.height * 2.4, pageWidth * .035);
      const compatibleSize = Math.abs(line.height - prev.height) < Math.max(2, prev.height * .28);
      const leftBand = Math.floor((line.x + pageWidth * .04) / (pageWidth * .32));
      const paragraphBand = Math.floor((paragraph.x + pageWidth * .04) / (pageWidth * .32));
      const barrier = dy > 0 && dy < line.height * 2 && lines.some((other) =>
        !attached.has(other.id) && (assigned.has(other.id) || protectedLines.has(other.id) || hasUnreadableText(other.text)) && other.y > prev.y && other.y < line.y &&
        other.x < line.x + line.width && other.x + other.width > line.x + line.width * .2);
      const continuation = dy < prev.height * 1.7 &&
        Math.abs(line.x - prev.x) < prev.height * .45;
      const lastText = inlineRows.get(prev.id)?.text || prev.text;
      // An indented first line can sit across a grid boundary from its own
      // continuation. Require a common detected block and an unfinished phrase.
      const owner = modelOwners.get(prev.id);
      const sameTextBlock = owner && owner === modelOwners.get(line.id);
      const hangingPhrase = sameTextBlock && /^[a-z]/u.test(readingRow.text) &&
        ((paragraph.lines.length === 1 && line.x < prev.x && prev.x < line.x + line.width &&
          /\b(?:by|of|in|the|and|with|from|to|for)$/iu.test(lastText)) ||
         (paragraph.lines.length > 1 && continuation && !/[.!?:]$/u.test(lastText)));
      const inlineList = /\b(?:components?|elements?)\s*:\s*$/i.test(lastText) && /^[a-z]/.test(line.text) &&
        Math.abs(line.x - prev.x) < prev.height * .4 && dy < prev.height * 1.35;
      const carriesValue = /\([^()]*=\s*[-+−]?\d[^()]*[,;]\s*[A-Za-z -]+:\s*$/.test(lastText) &&
        /^[A-Za-z][A-Za-z0-9]{0,5}\s*=\s*[-+−]?\d/u.test(readingRow.text);
      if (line.continuesStatistic && prev.id !== line.continuesStatistic) continue;
      const endsSentence = !line.continuesStatistic && !inlineList && !carriesValue && /[.!?。:]\s*(?:\[\d+(?:\s*[,–-]\s*\d+)*\]\s*)*$/.test(lastText.trim()) &&
        !/^[a-z]/.test(line.text);
      if (dy > 0 && dy < Math.max(line.height, prev.height) * 1.85 && compatibleX && compatibleSize &&
        (leftBand === paragraphBand || hangingPhrase) && !barrier && (paragraph.lines.length < 14 || continuation) && !endsSentence) {
        if (!best || prev.y > best.paragraph.lines.at(-1).y) best = { paragraph, inlineList };
      }
    }
    if (best) {
      best.paragraph.lines.push(line);
      if (best.inlineList) best.paragraph.continuesAfterColon = true;
    } else paragraphs.push({ page: line.page, x: line.x, lines: [line] });
  }
  return paragraphs.map((paragraph) => {
    const first = paragraph.lines[0];
    const withNotation = !paragraph.displayLines && paragraph.lines.some(line => inlineRows.has(line.id));
    const displayLines = withNotation ? paragraph.lines.map(line => inlineRows.get(line.id) || { ...line }) : paragraph.displayLines;
    const physicalLines = withNotation ? paragraph.lines.flatMap(line => {
      const extra = inlineRows.get(line.id)?.extras || [];
      for (const fragment of extra) protectedLines.delete(fragment.id);
      return [line, ...extra];
    }) : paragraph.lines;
    let text = '';
    for (const line of displayLines || paragraph.lines) {
      const next = line.text.trim();
      if (paragraph.role === 'abstract' && /^[®™©]$/.test(next)) continue;
      if (/https?:\/\/[A-Za-z0-9.-]+[.]$/i.test(text) && /^(?:com|org|net|edu|gov|io|ac|co)(?=[\s/.)]|$)/i.test(next)) {
        text += next;
      } else if (/\b[A-Z]{2,8}\/$/.test(text) && /^[A-Z]{2,8}\b/.test(next)) {
        text += next;
      } else if (wrappedHyphen.test(text) && /^[a-z]/i.test(next) && !/^(?:and|or)\s/i.test(next) &&
          (/^[a-z]/.test(next) || paragraph.role === 'section-heading')) {
        const stem = text.slice(0, -1).trimEnd();
        const compound = keepWrappedHyphen(stem,next) ||
          (/\b[A-Z][A-Za-z0-9-]{1,18}$/.test(stem) && /^mediated\b/i.test(next));
        text = stem + (compound ? text.at(-1) : '') + next;
      }
      else text += `${text ? ' ' : ''}${next}`;
    }
    const repairedCompound = /\btransportermediated\b/i.test(text);
    text = repairLigatures((paragraph.text || text).replace(/\s+/g, ' ').trim())
      .replace(/−\s+(?=\d)/gu, '−')
      .replace(/\b(one|two|three|four|multi)[-‐‑]\s+(?=dimensional\b)/gi, '$1-')
      .replace(/\b([xyz])\s*[-‐‑–]\s*axis\b/gi, '$1-axis')
      .replace(/\btransportermediated\b/gi, 'transporter-mediated')
      .replace(/\s*∕\s*/gu, ' / ');
    const x = Math.min(...paragraph.lines.map((line) => line.x));
    const right = Math.max(...physicalLines.map((line) => line.x + line.width));
    const top = Math.min(...paragraph.lines.map((line) => line.y - line.height));
    const bottom = Math.max(...paragraph.lines.map((line) => line.y + line.height * .18));
    const last = paragraph.lines.at(-1);
    const continuation = paragraph.lines.length > 14 || paragraph.continuesAfterColon ? `-through-${last.id}` : '';
    const repair = displayLines?.some(line => line.stitched) ? '-stitched' : displayLines?.some(line => line.reconstructed) ? '-notation' :
      paragraph.lines.some((line) => line.repaired) || repairedCompound ? '-restored' : '';
    const definitions = /^(?:General|Subscripts)\.\s/.test(text) && text.split(';').length >= 4 ? '-terms' : '';
    const prefix = paragraph.role || 'paragraph-v2';
    return { id: `${prefix}-${first.id}${continuation}${repair}${definitions}`, role: paragraph.role, page: paragraph.page, text, x, top, width: right - x, height: bottom - top,
      fontSize: displayLines?.[0].height || first.height, lines: physicalLines, displayLines };
  }).filter((paragraph) => /\p{L}{3}/u.test(paragraph.text)).sort((a, b) => a.top - b.top || a.x - b.x);
}
