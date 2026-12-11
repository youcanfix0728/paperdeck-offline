import { extractLines, isFormula, isSectionSampleSize, paragraphsFromLines } from './pdf-layout.js';
import { touchesLatinLigature, keepWrappedHyphen } from './pdf-inline.js';
import { columnContinuationBlocks } from './page-continuation.js';

const figureLabel = /^(?:fig\.\s*|f\s*i\s*g\s*u\s*r\s*e\s+)s?\d+[a-z]?(?:\s*$|[.:]|\s+(?!shows?\b|presents?\b|plots?\b|reports?\b|compares?\b|illustrates?\b|depicts?\b|summari[sz]es?\b|demonstrates?\b))/i;
const inlineFigureOrTableReference = /^(?:fig\.\s*|(?:figure|table)\s+)(?:s?\d+\s*[a-z]?|[ivxlcdm]+)\s*[\])]/i;
const figureNumberOnly = /^(?:fig\.\s*|f\s*i\s*g\s*u\s*r\s*e\s+)s?\d+[a-z]?\s*[.:]?$/i;
const tabularDates = /^(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\.?\s+(?:19|20)\d{2}\s*)+$/;
const tableLabel = /^table\s+(?:\d+|[ivxlcdm]+)(?:\s*$|[.:]|\s+(?!(?:is|are|was|were|has|have|can|may|shows?|presents?|reports?|compares?|lists?|summari[sz]es?|demonstrates?)\b))/i;
const noteLabel = /^(?:abbreviations\s*:|electronic supplementary material|article, publication date|address correspondence|corresponding author|original em italiano\b|traduzido para o portugu[eê]s\b|copyright\b|an erratum has been published|printed in\b)/i;
const publicationDate = /^(?:received|revised|accepted|published)(?:\s+(?:online|on|in))*\s*(?::|(?=\d|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z.]*\b))/i;
const abstractLabel = /^(?:\d+(?:\.\d+)*[.)|]\s*)?a\s*b\s*s\s*t\s*r\s*a\s*c\s*t\b\s*[:.]?\s*/i;
const afterAbstract = /^(?:(?:\d+[.\s|]+)?key\s*words\b|(?:\d+\.?\s+)?(?:introduction|background|materials and methods)\s*$)/i;
export const referenceHeading = /^(?:\d+\.?\s+)?(?:references|bibliography|literature cited)\s*[:.]?$/i;

function transformedBounds(matrix, [x1, y1, x2, y2]) {
  const dots = [[x1, y1], [x1, y2], [x2, y1], [x2, y2]].map(([x, y]) =>
    [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]]);
  return {
    left: Math.min(...dots.map(([x]) => x)), right: Math.max(...dots.map(([x]) => x)),
    top: Math.min(...dots.map(([, y]) => y)), bottom: Math.max(...dots.map(([, y]) => y)),
  };
}

// Connected regions of vector ink identify plots and diagrams independently
// of the tiny text objects that make up their axes and legends.
function vectorRegions(paths, width, height) {
  const size = width * .014;
  const columns = Math.ceil(width / size), rows = Math.ceil(height / size);
  const cells = new Set();
  for (const box of paths) {
    const x1 = Math.max(0, Math.floor((box.left - size * .45) / size));
    const x2 = Math.min(columns - 1, Math.floor((box.right + size * .45) / size));
    const y1 = Math.max(0, Math.floor((box.top - size * .45) / size));
    const y2 = Math.min(rows - 1, Math.floor((box.bottom + size * .45) / size));
    for (let y = y1; y <= y2; y++) {
      for (let x = x1; x <= x2; x++) cells.add(y * columns + x);
    }
  }
  const regions = [];
  for (const origin of cells) {
    cells.delete(origin);
    const queue = [origin];
    let left = columns, right = 0, top = rows, bottom = 0;
    for (let head = 0; head < queue.length; head++) {
      const cell = queue[head], x = cell % columns, y = Math.floor(cell / columns);
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (x + dx < 0 || x + dx >= columns) continue;
          const next = (y + dy) * columns + x + dx;
          if (cells.delete(next)) queue.push(next);
        }
      }
    }
    if (right - left >= 3 && bottom - top >= 3 && queue.length >= 14) {
      regions.push({ left: left * size, right: (right + 1) * size, top: top * size, bottom: (bottom + 1) * size });
    }
  }
  return regions;
}

export function pageGraphics(operators, viewport, ops, multiply) {
  const { width, height } = viewport;
  let matrix = viewport.transform;
  let alpha = 1, blend = 'source-over', fill = '#000000';
  const stack = [], paths = [], images = [], rules = [];
  for (let i = 0; i < operators.fnArray.length; i++) {
    const op = operators.fnArray[i];
    const args = operators.argsArray[i] || [];
    if (op === ops.save || op === ops.paintFormXObjectBegin) {
      stack.push({ matrix, alpha, blend, fill });
      if (op === ops.paintFormXObjectBegin && args[0]) matrix = multiply(matrix, args[0]);
    } else if (op === ops.restore || op === ops.paintFormXObjectEnd) {
      ({ matrix, alpha, blend, fill } = stack.pop() || { matrix: viewport.transform, alpha: 1, blend: 'source-over', fill: '#000000' });
    } else if (op === ops.transform) {
      matrix = multiply(matrix, args);
    } else if (op === ops.setGState) {
      for (const [key, value] of args[0] || []) {
        if (key === 'ca') alpha = value;
        if (key === 'BM') blend = value;
      }
    } else if (op === ops.setFillRGBColor) {
      fill = args[0];
    } else if (op === ops.constructPath || op === ops.paintImageXObject || op === ops.paintInlineImageXObject || op === ops.paintImageMaskXObject) {
      const path = op === ops.constructPath;
      const coordinates = path ? args[2] : [0, 0, 1, 1];
      if (coordinates?.length !== 4 || !coordinates.every(Number.isFinite)) continue;
      if (path && [ops.endPath, ops.clip, ops.eoClip].includes(args[0])) continue;
      // Translucent multiply fills are background marks on journal proofs.
      // Their bounding boxes may cross prose several lines away from the ink.
      if (path && [ops.fill, ops.eoFill].includes(args[0]) &&
          (fill === '#ffffff' || (alpha <= .16 && blend === 'multiply'))) continue;
      const box = transformedBounds(matrix, coordinates);
      const w = box.right - box.left, h = box.bottom - box.top;
      if (h < width * .0035 && w > width * .23) {
        rules.push(box);
        continue;
      }
      if (w > width * .93 || h > height * .76 || (w < width * .002 && h < width * .002)) continue;
      if (!path && w >= width * .024 && h >= width * .024) images.push(box);
      else paths.push(box);
    }
  }
  const vectors = vectorRegions(paths, width, height);
  return { images, regions: [...images, ...vectors], rules };
}

const overlapX = (line, box) => Math.min(line.x + line.width, box.right) - Math.max(line.x, box.left);

// Body text continuing across a raster edge on several baselines provides
// evidence that the raster sits behind that text. Keep ambiguous images.
export function isProseBackdrop(box, lines, modelOwners, visualOwners) {
  const heights = [];
  const regions = new Set();
  for (const line of lines) {
    if (line.y < box.top || line.y > box.bottom) continue;
    const inside = overlapX(line, box);
    if (inside < line.height * 3) continue;
    if (visualOwners.has(line.id)) return false;
    const owner = modelOwners.get(line.id);
    if (!owner || !['text', 'abstract', 'content'].includes(owner.role) ||
        line.width - inside < line.height * 2 || (line.text.match(/\b[A-Za-z]{2,}\b/g) || []).length < 5) continue;
    heights.push(line.y);
    regions.add(owner);
  }
  return heights.length >= 5 && regions.size >= 2 &&
    Math.max(...heights) - Math.min(...heights) >= (box.bottom - box.top) * .35;
}

function protectPanelCaptions(caption, lines, regions, mark) {
  // A multi-panel figure can have separate captions between the panels and
  // the main caption. Require side-by-side markers aligned with artwork.
  const panels = lines.filter(line => /^\([a-z]\)\s+\p{L}/iu.test(line.text) &&
    line.y < caption.y && caption.y - line.y < caption.height * 8 &&
    overlapX(line, { left: caption.x, right: caption.x + caption.width }) >= line.width * .8 &&
    regions.some(box => line.top >= box.bottom - line.height &&
      line.top - box.bottom <= line.height * 3 && overlapX(line, box) >= line.width * .72));

  for (const panel of panels) {
    const paired = panels.some(other => other !== panel && Math.abs(other.y - panel.y) < panel.height &&
      (other.x >= panel.x + panel.width || panel.x >= other.x + other.width));
    if (!paired) continue;
    mark(panel, 'figure caption');
    let last = panel;
    for (const line of lines) {
      if (line.y <= panel.y || line.y >= caption.y || Math.abs(line.x - panel.x) > panel.height * .65 ||
        line.x + line.width > panel.x + panel.width + panel.height || line.height < panel.height * .75) continue;
      if (line.y - last.y > panel.height * 1.55 || line.height > panel.height * 1.15) break;
      mark(line, 'figure caption');
      last = line;
    }
  }
}

function protectEquationBands(lines, mark) {
  const operators = /[=∑∫∂]|(?:^|\s)[−+⋅](?=\s|$)/u;
  const encodedOperator = /^[\x01-\x08\x0e-\x1f]+$/u;
  const label = /^\([1-9]\d{0,3}[a-z]?\)$/i;
  const anchors = lines.filter(line => (operators.test(line.text) || encodedOperator.test(line.text)) && !isSectionSampleSize(line.text) &&
    (line.text.match(/\b[A-Za-z]{4,}\b/g) || []).length < 3);
  for (const anchor of anchors) {
    const encoded = encodedOperator.test(anchor.text);
    const proof = lines.some(line => line !== anchor && Math.abs(line.y - anchor.y) <= anchor.height * .85 &&
      (!encoded || Math.abs(line.x - anchor.x) <= anchor.height * 9) &&
      (label.test(line.text) || operators.test(line.text) || encoded && encodedOperator.test(line.text)));
    if (!proof && !/[∑∫∂]/u.test(anchor.text)) continue;
    mark(anchor, 'equation');
    for (const line of lines) {
      if (Math.abs(line.y - anchor.y) > Math.max(line.height, anchor.height) * 1.14) continue;
      const shortOperand = line.text.length <= 15 && !/[A-Za-z]{4,}/.test(line.text) &&
        /^[\p{L}\p{N}\p{Sm}\p{P}\s]+$/u.test(line.text);
      const subscript = line.height < anchor.height * .84 &&
        /^(?:(?:lymph|blood|plasma|organ|tissue|int|ext|vas|exv|crit|rest)|[A-Za-z]{1,6}(?:_[A-Za-z0-9]{1,8}){1,3}(?:\s+[a-z])?)$/iu.test(line.text);
      const derivative = /^(?:d[CVANQ]|[CVANQ])\s+(?:lymph|blood|plasma|organ|tissue)$/i.test(line.text);
      const encodedOperand = encoded && (/^[A-Z]{3,8}$|\bd[A-Z][A-Za-z]+(?:\/dt|dt)\b/u.test(line.text) ||
        /\b(?:PS|CL)\w{1,5}\s*\/\s*\d/u.test(line.text) ||
        /^(?:\(\d+\)\s*)?(?:rat|human)(?:\b\s*\([^)]*\))?$/i.test(line.text));
      if (!shortOperand && !subscript && !derivative && !encodedOperand && !isFormula(line.text)) continue;
      if (line.x + line.width >= anchor.x - anchor.height * 7.3 &&
        line.x <= anchor.x + anchor.width + anchor.height * 7.3) mark(line, 'equation');
    }
  }
}

function tableWithoutRules(caption, lines, width, height) {
  const cellValue = /^\s*[-−+]?\d+(?:[.,]\d+)*(?:\s*(?:±|[–−])\s*\d+(?:[.,]\d+)*)?(?:\s*\([^)]{1,15}\))?\s*%?\s*$/u;
  const rows = [];
  for (const line of lines) {
    if (line.y <= caption.y || line.y > caption.y + height * .55) continue;
    const last = rows.at(-1);
    if (last && line.y - last.y < Math.max(2, line.height * .3)) last.lines.push(line);
    else rows.push({ y: line.y, lines: [line] });
  }
  const grid = rows.map(row => ({ ...row, values: row.lines.filter(line => cellValue.test(line.text)) }))
    .filter(row => row.values.length >= 2 && row.lines.length >= 3);
  const first = grid.find(row => row.y - caption.y < height * .14 && row.values.at(-1).x - row.values[0].x > width * .09);
  if (!first) return null;
  const matches = row => first.values.filter(cell => row.values.some(value => Math.abs(value.x - cell.x) < width * .046)).length >= 2;
  const headers = lines.filter(line => line.y >= caption.y && line.y < first.y &&
    /^(?:parameters?|characteristics?|variables?|measures?)\s*$/i.test(line.text));
  const sequence = [first];
  for (const row of grid) {
    if (row.y <= first.y) continue;
    const last = sequence.at(-1);
    if (row.y - last.y > caption.height * 4.2) {
      // A repeated aligned header can introduce another cohort in the same grid.
      const repeatedHeader = row.y - last.y <= caption.height * 8.5 && headers.some(header => lines.some(line =>
        line.y > last.y && line.y < row.y && line.text.toLowerCase() === header.text.toLowerCase() &&
        Math.abs(line.x - header.x) < caption.height * .4));
      if (!repeatedHeader) break;
    }
    if (matches(row)) sequence.push(row);
  }
  if (sequence.length < 3) return null;
  const midpoint = width * .50;
  const independentRightColumn = first.values.at(-1).x < midpoint && caption.x + caption.width <= midpoint &&
    lines.filter(line => line.baseline >= first.y && line.baseline <= sequence.at(-1).y &&
      line.x >= midpoint && line.x < width * .57 && line.width >= width * .27 &&
      (line.text.match(/\b[A-Za-z]{3,}\b/g) || []).length >= 5).length >= 3;
  const cells = sequence.flatMap(row => row.lines.filter(line => line.width <= width * .3 &&
    (!independentRightColumn || line.x + line.width <= midpoint)));
  const left = Math.min(...cells.map(line => line.x), caption.x) - caption.height * 1.2;
  const padded = Math.max(...cells.map(line => line.x + line.width), caption.x + caption.width) + caption.height * 3;
  const right = independentRightColumn ? Math.min(midpoint, padded) : padded;
  return { left, right, top: caption.y, bottom: sequence.at(-1).y + caption.height * .75 };
}

function continuedTableBand(caption, lines, rules, width, height) {
  if (!/\btable\s+(?:\d+|[ivxlcdm]+)\s*\(continued\)\s*$/i.test(caption.text)) return null;
  const start = rules.find(rule =>
    rule.top > caption.y && rule.top < caption.y + 2.5 * caption.height &&
    rule.left > caption.x + caption.height && rule.left < caption.x + width * .28);
  if (!start) return null;
  const aligned = rules.filter(rule => rule.top >= start.top && rule.top < height * .95 &&
    Math.abs(rule.left - start.left) < caption.height * .3 && Math.abs(rule.right - start.right) < caption.height * .3)
    .sort((a, b) => a.top - b.top);
  if (aligned.length < 3) return null;
  const bottom = aligned.at(-1).bottom;
  const farValues = lines.filter(line => line.y >= start.top && line.y <= bottom &&
    line.x >= width * .65 && /^[-−+]?\d+(?:[.,]\d+)*$/.test(line.text));
  if (new Set(farValues.map(line => Math.round(line.y / caption.height))).size < 3) return null;
  const right = Math.max(...farValues.map(line => line.x + line.width), ...lines.filter(line =>
    line.y >= start.top && line.y < aligned[1].top && line.x >= caption.x &&
    line.x < width * .9 && line.width < width * .31).map(line => line.x + line.width));
  return { top: start.top, bottom, right: right + caption.height * .5 };
}

function protectLetteredTableNotes(caption, table, lines, pageWidth, mark) {
  const markers = [];
  for (const line of lines) {
    if (line.baseline <= table.bottom || line.x < table.left || Math.abs(line.x - caption.x) > caption.height ||
        !/^[a-z]$/u.test(line.text)) continue;
    const body = lines.find(candidate => candidate.baseline > line.baseline &&
      candidate.baseline - line.baseline <= caption.height * .65 &&
      candidate.x >= line.x + line.width && candidate.x - line.x <= caption.height * 2 &&
      candidate.height >= line.height / .85 && /[A-Za-z]{3,}/.test(candidate.text));
    if (!body) continue;
    const previous = markers.at(-1);
    if (!previous && (line.baseline - table.bottom > caption.height * 6 || line.text !== 'a')) continue;
    if (previous && (line.text.charCodeAt(0) !== previous.line.text.charCodeAt(0) + 1 ||
        line.baseline - previous.line.baseline > caption.height * 5.5)) break;
    markers.push({ line, body });
  }
  if (markers.length < 2) return;
  // Non-numeric cells in the last rows can be missed by grid detection.
  const lastRows = lines.filter(line => line.baseline > table.bottom && line.baseline < markers[0].line.baseline &&
    line.x >= table.left && line.x + line.width <= table.right);
  for (const line of lastRows) {
    const row = lastRows.filter(cell => Math.abs(cell.baseline - line.baseline) <= caption.height * .3);
    if (row.filter(cell => /^(?:NA|N\/A|[-+−]?\d)/i.test(cell.text)).length >= 2) mark(line, 'table');
  }
  const right = Math.min(table.right, Math.max(...markers.map(({ body }) => body.x + body.width)) + caption.height);
  const columnWidth = Math.min(pageWidth * .55, right - caption.x);
  for (const [index, { line, body }] of markers.entries()) {
    mark(line, 'table note');
    mark(body, 'table note');
    const next = markers[index + 1]?.line.baseline ?? Infinity;
    let baseline = body.baseline;
    for (const candidate of lines) {
      if (candidate.baseline <= body.baseline || candidate.baseline >= next ||
          candidate.x < table.left || candidate.x > caption.x + caption.height * 2 ||
          candidate.x + candidate.width > caption.x + columnWidth) continue;
      if (candidate.baseline - baseline > body.height * 1.65 || Math.abs(candidate.height - body.height) > body.height * .15) break;
      mark(candidate, 'table note');
      baseline = candidate.baseline;
    }
  }
}

export function protectedText(lines, width, height, page, { regions, rules, images = [] },
    modelOwners = new Map(), visualOwners = new Map()) {
  const output = new Map();
  const mark = (line, reason) => { if (!output.has(line.id)) output.set(line.id, reason); };
  const unit = width / 585;
  const abstract = page === 1 && lines.find((line) => /^abstract\b/i.test(line.text.trim()));
  const titleSize = abstract && Math.max(...lines.filter((line) => line.y < abstract.y).map((line) => line.height));
  const authorNote = page === 1 && lines.find(line => line.y > height * .62 && line.x < width * .35 &&
    line.width < width * .49 && /contributed equally|co-first author/i.test(line.text));
  for (const line of lines) {
    if (page === 1 && /^this article is categorized under\s*:/i.test(line.text)) {
      mark(line, 'author or publication information');
      for (const category of lines) {
        if (category.y > line.y && category.y <= line.y + line.height * 4 &&
          category.x >= line.x - unit && category.x <= line.x + 35 * unit && /\s>\s/.test(category.text)) {
          mark(category, 'author or publication information');
        }
      }
    }
    if (page === 1 && line.y > height * .60 &&
      /^(?:correspondence\s*:|author contributions\s*$|conflict of interest\s*$)/i.test(line.text)) {
      following(line, 'author or publication information');
    }
    if (authorNote && line.y >= authorNote.y && line.x < width * .35 && line.x + line.width <= width * .51) {
      mark(line, 'author or publication information');
    }
    if (page === 1 && (/contributed equally|co-first author/i.test(line.text) ||
      line.y > height * .65 && /^(?:\s*[*†]\s*[A-Z]|department of\b|faculty of\b|school of\b)|\S+@\S+/i.test(line.text))) {
      following(line, 'author or publication information');
    }
    if (abstract && line.y < abstract.y && line.height < titleSize * .84) mark(line, 'author or publication information');
    if (page > 1 && line.y < height * .085 && /^ACS Synthetic Biology$/i.test(line.text) &&
        lines.some(peer => Math.abs(peer.y - line.y) < line.height * .65 && /pubs\.acs\.org\//i.test(peer.text))) {
      mark(line, 'page header or footer');
    }
    if (line.y < height * .085 && /^(?:pubs\.acs\.org\/\S+|Research Article)$/i.test(line.text)) {
      mark(line, 'page header or footer');
    }
    if (line.y <= height * .047 || line.y >= height * .948 ||
        (line.y < height * .058 && line.height < 11 * unit)) mark(line, 'page header or footer');
    if (line.y >= height * .91 && /^(?:(?:https?:\/\/|www\.)\S+|CPT\s*:\s*Pharmacometrics\s*&\s*Systems Pharmacology)$/iu.test(line.text)) {
      mark(line, 'page header or footer');
    }
    if (line.y < height * .09 && /^(?:[A-Z][\w.’'-]*\s+){1,5}et\s+al\.?$/i.test(line.text)) mark(line, 'page header or footer');
    if (line.y > height * .86 && /\bauthor manuscript\b.*\bavailable in PMC\b/i.test(line.text)) mark(line, 'page header or footer');
    if (tabularDates.test(line.text)) mark(line, 'tabular date');
    const visual = visualOwners.get(line.id);
    if (displayMathRoles.has(visual?.role)) mark(line, 'display equation');
    if (isFormula(line.text) || /^\(\s*%\s+of\b/i.test(line.text) ||
        /^(?:liver \d+ to \d+|(?:liver )?extracellular compartments?(?: \d+(?: to \d+)?)?|bile or gastrointestinal tract):$/i.test(line.text)) mark(line, 'equation');
    const bodyOwner = modelOwners.get(line.id);
    const modelProse = bodyOwner?.score >= .9 && /[A-Za-z]{2,}.*[A-Za-z]{2,}/.test(line.text);
    const proseHeading = !visual && (bodyOwner?.role === 'paragraph_title' ||
      /^(?:author summary|what did the researchers (?:do|find)\?|why was this study done\?|what do these findings mean\?)$/i.test(line.text));
    const proseRun = line.width >= line.height * 12 && (line.text.match(/\b[A-Za-z]{2,}\b/g) || []).length >= 5;
    const artwork = regions.some(box => {
      // A connected vector box can enclose prose even when the drawing's ink
      // does not. Prefer confident text ownership outside detected graphics.
      if (!visual && !images.includes(box) &&
          (modelProse || proseHeading || (proseRun && overlapX(line, box) < line.width * .55))) return false;
      return Math.min(line.bottom, box.bottom) - Math.max(line.top, box.top) > Math.min(3 * unit, line.height * .28) &&
        overlapX(line, box) > Math.min(line.width * .18, 9 * unit);
    });
    if (artwork) mark(line, 'figure artwork');
    if (!proseHeading && line.width < width * .25 && regions.some((box) =>
      line.top < box.bottom + 17 * unit && line.bottom > box.top - 17 * unit &&
      overlapX(line, { left: box.left - 7 * unit, right: box.right + 7 * unit }) > line.width * .55 &&
      (/^time\s*\(/i.test(line.text.replace(/(?<=\w)\s(?=\w)/g, '')) || line.text.length < 25))) mark(line, 'figure label');
    if (line.text.length < 48 && /[\x00-\x08\x0b-\x1f]/.test(line.text) &&
      (line.text.match(/\b[a-z]{4,}\b/gi) || []).length <= 3) mark(line, 'equation');
  }

  const equations = lines.filter((line) => output.get(line.id) === 'equation' &&
    /[\x00-\x08\x0b-\x1f=×÷]/.test(line.text));
  let hasReferenceHeading = false;
  for (const line of lines) {
    if (line.width > width * .27 || line.text.length >= 32) continue;
    const nearEquation = equations.some((other) => Math.abs(line.y - other.y) < 10 * unit &&
      line.x < other.x + other.width + 14 * unit && line.x + line.width > other.x - 14 * unit);
    const fragment = /^(?:Dose|initial|max\d*|[A-Z][a-z]{0,2}(?:[,/_]\w+)?)$/i.test(line.text) ||
      !/\b[a-z]{5,}\b/i.test(line.text);
    if (nearEquation && fragment) mark(line, 'equation');
  }
  protectEquationBands(lines, mark);
  const equationLabel = /^(?:(?:\([\d′’']+\)\s*)?(?:rat|human)(?:\s*\((?:intravenous|intraduodenal)\))?\s*$|(?:\([\d′’']+\)\s*)?(?:rat|human)\b.{0,14}\bd\s*[CXV]\w*\s*\/\s*d?t\b)/i;
  const equationOperand = /^(?:\(?\s*(?:PS(?:dif|inf|bile)|CLmet)\s*\/\s*\d+\b|[BT]\s+HEi\s*$)/i;
  for (const line of lines) {
    if (line.width > width * .24) continue;
    const operand = equationOperand.test(line.text);
    if (!operand && !equationLabel.test(line.text)) continue;
    // A label precedes its equation. A short operand can sit on either side
    // of the anchor, including on a slightly shifted script baseline.
    if (equations.some(other => other !== line &&
        Math.abs(other.baseline - line.baseline) < line.height * (operand ? .67 : .29) &&
        (operand ? line.x < other.x + other.width + line.height * 4 &&
          line.x + line.width > other.x - line.height * 3 :
          other.x >= line.x && other.x - line.x - line.width < line.height * 4))) mark(line, 'equation');
  }
  for (const line of lines) {
    if (!/^for\s+all\s+[a-z]\s*[.,]?$/iu.test(line.text)) continue;
    if (lines.some(other => (output.get(other.id) === 'equation' ||
        /[∗⋅∑∫]/u.test(other.text) && !/\b[A-Za-z]{4,}\b/.test(other.text)) &&
      Math.abs(line.baseline - other.baseline) <= line.height * .54 &&
      other.x < line.x && line.x - (other.x + other.width) < line.height * 8)) mark(line, 'equation');
  }

  function following(start, reason, sizeLimit = start.height * 1.13) {
    let last = start.y;
    for (const line of lines) {
      if (line.y < start.y || line.x < start.x - 12 * unit ||
        line.x > start.x + Math.max(24 * unit, start.width * .42)) continue;
      if (line.y - last > Math.max(13 * unit, start.height * 1.65) || line.height > sizeLimit) break;
      mark(line, reason);
      last = line.y;
    }
  }

  const proseHeights = lines.filter(line => line.width > width * .24 &&
    (line.text.match(/\b[A-Za-z]{3,}\b/g) || []).length >= 7).map(line => line.height).sort((a, b) => a - b);
  const bodyHeight = proseHeights[Math.floor(proseHeights.length / 2)];
  for (const line of lines) {
    if (figureLabel.test(line.text) && !inlineFigureOrTableReference.test(line.text)) {
      const nearby = regions.filter((box) => box.top <= line.y + 100 * unit &&
        box.bottom >= line.top - 46 * unit && (overlapX(line, box) > 0 || Math.abs(box.right - line.x) < 35 * unit));
      // A figure reference can open a normal body paragraph. Require a
      // nearby figure or caption typography before protecting its text.
      if (nearby.length || line.height < bodyHeight * .90) {
        const firstCaption = figureNumberOnly.test(line.text) && lines.find(candidate =>
          candidate.y > line.y && candidate.y - line.y < Math.max(18 * unit, line.height * 2.1) &&
          Math.abs(candidate.x - line.x) < 16 * unit && /\p{L}{3}/u.test(candidate.text));
        const captionSize = firstCaption ? Math.max(line.height * 1.2, firstCaption.height * 1.1) : line.height * 1.13;
        following(line, 'figure caption', captionSize);
        protectPanelCaptions(line, lines, regions, mark);
        for (const box of nearby) {
          for (const label of lines) {
            if (label.y < line.y && label.top > box.top - 18 * unit && label.bottom < box.bottom + 22 * unit &&
              label.width < width * .32 && overlapX(label, { left: box.left - 14 * unit, right: box.right + 14 * unit }) > label.width * .55) {
              mark(label, 'figure label');
            }
          }
        }
      }
    }
    if (/^(?:www\.[\w.-]+\.[a-z]{2,}(?:\/\S*)?|(?:doi\s*:\s*)?https?:\/\/doi\.org\/\S+)$/i.test(line.text)) {
      mark(line, 'page header or footer');
    }
    if (publicationDate.test(line.text)) mark(line, 'publication information');
    if (/^(?:associated content|(?:\*\s*[^A-Za-z]*\s*)?supporting information|the supporting information is available free of charge at)\s*$/i.test(line.text)) {
      mark(line, 'publication information');
    }
    if (noteLabel.test(line.text)) following(line, 'footnote or affiliation');
    if (/^(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}$/i.test(line.text) &&
        lines.some(label => /^(?:received|revised|accepted|published)\s*:/i.test(label.text) &&
          Math.abs(line.baseline - label.baseline) < line.height * .4 &&
          line.x >= label.x + label.width && line.x - label.x - label.width < line.height * 2)) {
      mark(line, 'publication information');
    }
    if (tableLabel.test(line.text) && !inlineFigureOrTableReference.test(line.text)) {
      const tableRules = rules.filter((box) => Math.abs(box.left - line.x) < 13 * unit &&
        box.top > line.y && box.top < line.y + height * .5).sort((a, b) => a.top - b.top);
      const drawing = regions.find((box) => Math.abs(box.left - line.x) < 26 * unit &&
        box.top >= line.top - 3 * unit && box.top < line.y + 56 * unit &&
        box.right - box.left > width * .29);
      const first = tableRules[0] || drawing;
      mark(line, 'table');
      const continued = continuedTableBand(line, lines, rules, width, height);
      if (continued) {
        for (const cell of lines) {
          if (cell.x < line.x - 2 * unit || cell.x + cell.width > continued.right || cell.y < continued.top) continue;
          if (cell.y <= continued.bottom) mark(cell, 'table');
          else if (cell.y - continued.bottom < 2.4 * line.height &&
            /^(?:[A-Z][A-Za-z0-9-]{1,12}\s+[^,]{2,55},\s*){2}/.test(cell.text)) {
            following(cell, 'table note');
          }
        }
      } else if (first && first.top - line.y < 55 * unit) {
        const nextRule = tableRules.filter((box) => Math.abs(box.right - first.right) < 22 * unit &&
          box.top < first.top + height * .43).at(-1) || first;
        const bottom = Math.max(nextRule.bottom, drawing?.bottom || 0);
        const belongs = (candidate) => candidate.x >= line.x - 2 * unit &&
          candidate.x + candidate.width <= first.right + 3 * unit;
        let foot = bottom;
        for (const candidate of lines) {
          if (!belongs(candidate) || candidate.y < line.y) continue;
          if (candidate.y <= bottom + 2 * unit) mark(candidate, 'table');
          else if (candidate.y - foot <= 15 * unit && candidate.height <= line.height * 1.08) {
            mark(candidate, 'table note');
            foot = candidate.y;
          }
        }
      } else {
        const unruled = tableWithoutRules(line, lines, width, height);
        if (!unruled) continue;
        protectLetteredTableNotes(line, unruled, lines, width, mark);
        for (const candidate of lines) {
          if (candidate.y > unruled.top && candidate.y <= unruled.bottom &&
            candidate.x >= unruled.left && candidate.x + candidate.width <= unruled.right) mark(candidate, 'table');
          if (candidate.y > unruled.bottom && candidate.y < unruled.bottom + line.height * 4 &&
            candidate.x >= unruled.left && candidate.x + candidate.width <= unruled.right &&
            /^(?:(?:notes?|abbreviations?|clinical)\s*:|data (?:are|were) (?:presented|expressed|reported) as\b)/i.test(candidate.text)) {
            following(candidate, 'table note');
          }
        }
      }
    }
    if (referenceHeading.test(line.text) && !output.has(line.id) && !visualOwners.has(line.id)) {
      hasReferenceHeading = true;
      for (const candidate of lines) {
        const right = candidate.x >= width * .48;
        const rightHeading = line.x >= width * .48;
        if ((right === rightHeading && candidate.y >= line.y) || (!rightHeading && right)) mark(candidate, 'references');
      }
    }
  }
  const bibliographyStarts = lines.filter(line => /^\d{1,3}\.\s+(?:[A-ZÀ-ÖØ-Þ][\p{L}'’-]+(?:\s+[A-Z]{1,4})[,.;]|Food and Drug Administration|FDA\s|European Medicines)/u.test(line.text));
  const bibliographyEvidence = lines.filter(line => /\bet al\.|\bdoi\b|\bavailable from:|\b\d{4};\s*\d+[:(]|\baccessed\s+\d+/i.test(line.text));
  const authorYearEntries = lines.filter(line =>
    /^[\p{Lu}][\p{L}'’–-]+(?:\s+[\p{Lu}][\p{L}'’–-]+)?\s+[A-Z]{1,3}\s*[,.;]/u.test(line.text) &&
    (/\(\d{4}[a-z]?\)/.test(line.text) || /,\s*(?:&\s*)?[\p{Lu}][\p{L}'’–-]+\s+[A-Z]{1,3}\b/u.test(line.text)));
  const publicationTags = lines.filter(line => /\[(?:PubMed|PMC|DOI)\s*:/i.test(line.text));
  const bracketedEntries = lines.filter(line => /^\[\d{1,3}\]\s+(?:[A-Z]\.\s*){1,4}[\p{Lu}][\p{L}’'-]+\s*,/u.test(line.text));
  const fullNameReferences = lines.flatMap(line => {
    const match = /^\[(\d{1,3})\]\s+(?:\p{Lu}[\p{L}'’.-]*\s+){1,4}\p{Lu}[\p{L}'’.-]+(?:,|\s+and\s+|\.\s+(?:19|20)\d{2}\b)/u.exec(line.text);
    return match ? [{ number: Number(match[1]), y: line.y }] : [];
  });
  const referenceNumbers = new Set(fullNameReferences.map(entry => entry.number));
  const fullNameContinuation = fullNameReferences.length >= 4 && fullNameReferences[0].y < height * .28 &&
    [...referenceNumbers].filter(number => referenceNumbers.has(number + 1)).length >= 2 &&
    lines.filter(line => /\b(?:doi\s*:|arxiv\s*:|https?\s*:\s*\/\/)/i.test(line.text)).length >= 2 &&
    !lines.some(line => /^appendix\b/i.test(line.text));
  const numberedContinuation = bibliographyStarts.length >= 3 && bibliographyEvidence.length >= 2 &&
    bibliographyStarts[0].y < height * .28;
  const authorYearContinuation = authorYearEntries.length >= 3 && publicationTags.length >= 2 &&
    authorYearEntries[0].y < height * .3;
  const bracketedContinuation = bracketedEntries.length >= 4 && bracketedEntries[0].y < height * .3;
  if (page > 1 && (numberedContinuation || authorYearContinuation || bracketedContinuation || fullNameContinuation) &&
      !hasReferenceHeading) {
    for (const line of lines) {
      if (line.y > height * .07) mark(line, 'references');
    }
  }
  return output;
}

function firstPageRegions(lines, protectedLines, width, { rules }, modelOwners) {
  const heading = lines.find(line => abstractLabel.test(line.text));
  if (!heading) return [];
  const groups = [];

  const standalone = !heading.text.replace(abstractLabel, '').trim();
  if (standalone && !protectedLines.has(heading.id)) {
    const number = heading.text.match(/^\d+(?:\.\d+)*/)?.[0];
    groups.push({ role: 'abstract-heading', lines: [heading], text: number ? number + '. Abstract' : 'Abstract' });
  }
  const body = lines.find(line => line.y > heading.y && Math.abs(line.x - heading.x) < width * .035 &&
    line.width > width * .12 && !protectedLines.has(line.id));
  const fontSize = Math.min(body?.height || heading.height, heading.height * 1.25);
  const modelAbstract = body && modelOwners.get(body.id)?.role === 'abstract';
  const collect = (anchor, start, includeHeading) => {
    const column = [];
    let last = start;
    for (const line of lines) {
      if (line.y < start.y || Math.abs(line.x - anchor) > width * .046) continue;
      if (line.y - last.y > fontSize * 2.28) break;
      if (afterAbstract.test(line.text) || noteLabel.test(line.text) || rules.some(rule =>
        rule.top > last.y + fontSize * .12 && rule.bottom < line.y - fontSize * .32 &&
        rule.left <= anchor + width * .02 && rule.right > anchor + width * .19)) break;
      if ((!includeHeading && line === heading) || protectedLines.has(line.id) ||
        line.height < fontSize * .79 || line.height > fontSize * 1.44 ||
        line.y === last.y && last !== start || !/[A-Za-z]{3}/.test(line.text)) continue;
      column.push(line);
      last = line;
    }
    return column;
  };
  if (body) {
    const start = standalone ? body : heading;
    const left = collect(heading.x, start, !standalone);
    const right = lines.find(line => line.x >= width * .47 && line.x < width * .62 &&
      line.y >= heading.y - fontSize * .2 && line.y <= body.y + fontSize * .3 && line.width > width * .23);
    const rightOwner = right && modelOwners.get(right.id);
    const continuation = heading.x < width * .22 && right && !afterAbstract.test(right.text) &&
      !(modelAbstract && rightOwner && rightOwner.role !== 'abstract') &&
      left.every(line => line.x + line.width < right.x + width * .012) ? collect(right.x, right, false) : [];
    if (modelAbstract) {
      const columns = [left, continuation];
      for (const column of columns) {
        let run = [], owner;
        for (const line of column) {
          const next = modelOwners.get(line.id);
          if (next?.role === 'abstract' && owner && owner !== next) {
            groups.push(makeFrontGroup('abstract', run, lines, protectedLines));
            run = [];
          }
          if (next?.role === 'abstract') owner = next;
          run.push(line);
        }
        if (run.length) groups.push(makeFrontGroup('abstract', run, lines, protectedLines));
      }
    } else if (left.length >= 2 && continuation.length >= 2 && /^[a-z]/.test(continuation[0].text)) {
      groups.push(makeFrontGroup('abstract', [...left, ...continuation], lines, protectedLines));
    } else {
      if (left.length >= 2) groups.push(makeFrontGroup('abstract', left, lines, protectedLines));
      if (continuation.length >= 2) groups.push(makeFrontGroup('abstract', continuation, lines, protectedLines));
    }
  }

  // Protect the affiliation column as a unit, including institution lines that
  // do not repeat the words “Department of” or an email address.
  for (const rule of rules) {
    if (rule.top < heading.y + fontSize * 5 || rule.left > width * .24 || rule.right > width * .54) continue;
    const below = lines.filter(line => line.top >= rule.top - 1 &&
      line.x >= rule.left - 4 && line.x + line.width < rule.right + width * .045);
    const start = below.find(line => line.y < rule.bottom + fontSize * 6 &&
      /@|department|institute|university|supplementary material/i.test(line.text));
    if (!start) continue;
    for (const line of below) {
      if (line.y > start.y + fontSize * 22 || afterAbstract.test(line.text)) break;
      if (line.height > fontSize * 1.09) continue;
      protectedLines.set(line.id, 'author or publication information');
    }
  }

  const introduction = lines.find(line => line.y > heading.y &&
    /^(?:\d+\.?\s+)?introduction\s*$/i.test(line.text) && !protectedLines.has(line.id));
  if (introduction) {
    groups.push({ role: 'section-heading', lines: [introduction], text: introduction.text });
    if (!modelAbstract) addFirstPageIntro(groups, introduction, lines, protectedLines, width, rules);
  }
  return groups;
}

// Copyright, funding and editorial metadata can run parallel to the abstract.
// Keep their original ink. A label in ordinary body text is not a sidebar:
// require distinct metadata fields and a sustained independent body column.
export function protectPublicationSidebar(lines, protectedLines, width, height) {
  const field = /^(citation|academic editor|editor|received|accepted|published|copyright|funding|competing interests|conflicts? of interest|data availability(?: statement)?|correspondence)\s*:/iu;
  const labels = lines.filter(l => field.test(l.text) && l.width < width * .36 &&
    (l.x < width * .28 || l.x > width * .56) && l.y > height * .07 && l.y < height * .93);
  const visited = new Set();
  for (const seed of labels) {
    if (visited.has(seed)) continue;
    const cluster = labels.filter(l => Math.abs(l.x-seed.x) < seed.height * .8).sort((a,b) => a.y-b.y);
    cluster.forEach(l => visited.add(l));
    if (new Set(cluster.map(l => field.exec(l.text)[1].toLowerCase())).size < 2) continue;
    const start = cluster[0], last = cluster.at(-1), onLeft = start.x < width * .28;
    const em = start.height, labelRight = Math.max(...cluster.map(l => l.x+l.width));
    const body = lines.filter(l => l.y >= start.y-em*4 && l.y <= last.y+em*4 &&
      l.width >= width*.33 && /[A-Za-z]{2,}\s+[A-Za-z]{2}/u.test(l.text) &&
      (onLeft ? l.x >= labelRight+em*.3 : l.x+l.width <= start.x-em*.3));
    if (body.length < 3 || Math.max(...body.map(l=>l.y))-Math.min(...body.map(l=>l.y)) < em*3) continue;
    const insideLane = onLeft ? l => l.x+l.width < Math.min(...body.map(b=>b.x)) - em*.12 :
      l => l.x > Math.max(...body.map(b=>b.x+b.width)) + em*.12;
    let previous = start;
    for (const line of lines) {
      if (!insideLane(line) || line.width > width * .36 || line.height > em*1.28 ||
          Math.abs(line.x-start.x) > em*1.05 && !/^open\s+access$/iu.test(line.text)) continue;
      if (line.y < start.y) {
        if (line.y >= start.y-em*6 && /^open\s+access$/iu.test(line.text)) protectedLines.set(line.id,'publication sidebar');
        continue;
      }
      if (line.y > last.y && (line.y-previous.y > em*1.95 || line.y >= height*.93 ||
          /^(?:abstract|introduction|methods|results|discussion|references)\b/iu.test(line.text))) break;
      // Different material can start in the same lane after a large gap.
      if (line.y < last.y && line.y-previous.y > em*5 && !field.test(line.text)) continue;
      protectedLines.set(line.id,'publication sidebar');
      previous = line;
    }
  }
}

function protectFrontMatter(lines, protectedLines, width, height, page) {
  if (page <= 2) protectPublicationSidebar(lines, protectedLines, width, height);
  const mark = line => protectedLines.set(line.id, 'author or publication information');
  const structured = lines.find(line => line.y < height * .43 && /^background\s*:/i.test(line.text) &&
    lines.some(row => row.y > line.y && row.y < height * .58 && /^methods\s*:/i.test(row.text)) &&
    lines.some(row => row.y > line.y && row.y < height * .65 && /^results\s*:/i.test(row.text)));
  const abstract = lines.find(line => line.y < height * (page === 1 ? .78 : .45) && abstractLabel.test(line.text));
  const start = abstract || structured;
  if (start) {
    // Some two-column abstracts start their continuation beside the heading.
    for (const row of lines) {
      const beside = row.x > start.x + width * .32 && row.y >= start.y - start.height * .35;
      if (row.y < start.y && !beside) mark(row);
    }
    return;
  }
  let candidates = [];
  let coverSheet = false;
  const proof = lines.find(line => /^journal pre-proofs$/i.test(line.text));
  const jstor = page === 1 && lines.some(line => /jstor\.org/i.test(line.text)) &&
    lines.find(line => /^author\(s\)\s*:/i.test(line.text));
  const portugueseNote = lines.find(line => /^original em italiano\b/i.test(line.text));
  if (proof) {
    const first = lines.find(line => line.y > proof.y && Math.abs(line.x - proof.x) < width * .05 &&
      line.y - proof.y < height * .13 && /\p{L}{3}/u.test(line.text));
    if (!first) return;
    let last = first;
    candidates.push(first);
    for (const row of lines) {
      if (row.y <= last.y || Math.abs(row.x - first.x) > width * .07) continue;
      if (row.y - last.y > first.height * 1.75 || row.height > first.height * 1.2) break;
      candidates.push(row);
      last = row;
    }
    coverSheet = true;
  } else if (jstor) {
    candidates = lines.filter(line => line.y < jstor.y && jstor.y - line.y < jstor.height * 2 && /\p{L}{3}/u.test(line.text));
    coverSheet = true;
  } else if (page === 2 && portugueseNote) {
    candidates = lines.filter(line => line.y < height * .28 && /\p{L}{3}/u.test(line.text) &&
      line.text === line.text.toUpperCase() && line.text.length > 12);
  } else if (page === 2 && lines.some(line => /department|university|corresponding author|faculty of|\S+@\S+/i.test(line.text))) {
    const upper = lines.filter(line => line.y < height * .27 && /\p{L}{3}/u.test(line.text));
    const other = lines.filter(line => line.y > height * .25 && line.y < height * .7 && /\p{L}{3}/u.test(line.text));
    // A continuation can set the abstract larger than its publication sidebar.
    // A font difference and an affiliation word do not override running prose.
    const continuation = lines.some(line => line.y < height * .7 &&
      line.width >= width * .29 && (/^[a-z]/.test(line.text) || /[.!?]$/.test(line.text)) &&
      (line.text.match(/\b[A-Za-z]{2,}\b/g) || []).length >= 9);
    if (continuation) {
      const labels = lines.filter(line => line.x + line.width <= width * .34 &&
        /^(?:funding|data availability(?: statement)?|competing interests|abbreviations)\s*:/i.test(line.text));
      if (labels.length >= 2 && lines.some(line => line.x >= width * .28 && line.width >= width * .4)) {
        const left = Math.min(...labels.map(line => line.x));
        for (const line of lines) {
          if (Math.abs(line.x - left) <= line.height && line.x + line.width <= width * .34) mark(line);
        }
      }
      return;
    }
    const maxFont = Math.max(...upper.map(line => line.height));
    const otherFonts = other.map(line => line.height).sort((a, b) => a - b);
    if (maxFont >= (otherFonts[Math.floor(otherFonts.length / 2)] || maxFont) * 1.24) {
      candidates = upper.filter(line => line.height >= maxFont * .9);
      coverSheet = candidates.reduce((n, line) => n + line.text.length, 0) > 28;
      if (!coverSheet) candidates = [];
    }
  }
  if (coverSheet) {
    for (const line of lines) mark(line);
    return;
  }
  if (page === 1) {
    const body = lines.filter(row => row.y > height * .32 && row.y < height * .75 && row.width > width * .22)
      .map(row => row.height).sort((a, b) => a - b);
    const median = body[Math.floor(body.length / 2)];
    const large = lines.filter(row => row.y < height * .32 && row.height > median * 1.33 && row.text.length > 5);
    const last = large.at(-1);
    if (last) {
      const firstBody = lines.find(row => row.y > last.y &&
        (/^(?:\d+\.?\s+)?(?:introduction|background|methods)\s*[:.]?$/i.test(row.text) ||
          (row.width > width * .25 && /[a-z]{3}\s+[a-z]{3}\s+[a-z]{3}/.test(row.text))));
      for (const row of lines) {
        if (row.y <= last.y || (row.y < (firstBody?.y ?? Infinity) && row.y - last.y < median * 3.2)) mark(row);
      }
    }
  } else {
    for (const line of candidates) mark(line);
  }
}

function addFirstPageIntro(groups, heading, lines, protectedLines, width, rules) {
  const assigned = new Set(groups.flatMap(group => group.lines));
  const prose = lines.filter(line => !assigned.has(line) && !protectedLines.has(line.id) &&
    line.y >= heading.y - 1 && line.width > width * .11 && /[A-Za-z]{3}/.test(line.text));
  const first = prose.find(line => Math.abs(line.x - heading.x) < width * .05 &&
    line.y - heading.y < heading.height * 3.8);
  if (!first) return;
  const second = heading.x < width * .23 && prose.find(line => line.x >= width * .47 && line.x < width * .61 &&
    line.y - heading.y < heading.height * 3.8 && line.width > width * .24);
  for (const column of [first, second].filter(Boolean)) {
    const base = column.height;
    const rows = [];
    let segment = [];
    for (const line of lines) {
      if (line.y < column.y || Math.abs(line.x - column.x) > width * .043) continue;
      if (assigned.has(line)) continue;
      const previous = segment.at(-1) || rows.at(-1)?.at(-1) || column;
      const section = /^(?:\d+(?:\.\d+)*\.?\s+)?(?:materials and methods|methods|results|discussion|conclusions?|references)\s*$/i;
      if (line.y - previous.y > base * 3 || section.test(line.text) || noteLabel.test(line.text) ||
        rules.some(rule => rule.top > previous.y + 1 && rule.top < line.top && rule.left <= column.x + 3 &&
          rule.right >= column.x + width * .16)) break;
      if (protectedLines.has(line.id) || line.height < base * .79 || line.height > base * 1.28 ||
        (segment.length && line.y <= previous.y) || !/[A-Za-z]{3}/.test(line.text)) continue;
      if (segment.length && (line.y - previous.y > base * 1.82 || segment.length >= 20 ||
        (/[.!?]$/.test(previous.text) && previous.width < width * .33 && line.x > column.x + base * .4))) {
        rows.push(segment);
        segment = [];
      }
      segment.push(line);
    }
    if (segment.length) rows.push(segment);
    for (const group of rows) {
      if (!group.length) continue;
      const region = makeFrontGroup('body', group, lines, protectedLines);
      groups.push(region);
      for (const line of region.lines) assigned.add(line);
    }
  }
}

function makeFrontGroup(role, rows, lines, protectedLines) {
  const claimed = new Set(rows);
  const texts = [];
  const referenceNumber = /^\d{1,3}(?:\s*[,–-]\s*\d{1,3})*$/u;
  const followsProse = (piece, row, pieces) => piece.height < row.height * .83 &&
    row.baseline - piece.y > row.height * .20 && row.baseline - piece.y < row.height * .64 &&
    pieces.some(base => Math.abs(base.y - row.baseline) < row.height * .1 &&
      /(?:[A-Za-z]{2}|[.!?,;)])$/u.test(base.text.trim()) &&
      Math.abs(piece.x - base.x - base.width) < row.height * .28);
  const columnRight = Math.max(...rows.map(row => row.x + row.width));
  const bodyPieces = new Map(role === 'body' ? rows.map(row => [row, lines.filter(line =>
    Math.abs(line.baseline - row.baseline) < row.height * .1 && line.x >= row.x - 1 &&
    line.x + line.width <= columnRight + row.height * .35).flatMap(line => line.pieces)]) : []);
  const displayLines = rows.map((row, index) => {
    const sameRow = [row];
    let right = row.x + row.width;
    for (const other of lines) {
      if (role === 'body' && referenceNumber.test(other.text) && other.pieces.length === 1) {
        const owner = rows.find(candidate => followsProse(other.pieces[0], candidate, bodyPieces.get(candidate)));
        if (owner) {
          if (owner === row && !claimed.has(other) &&
              (!protectedLines.has(other.id) || protectedLines.get(other.id) === 'equation')) {
            claimed.add(other);
            protectedLines.delete(other.id);
            sameRow.push(other);
            right = Math.max(right, other.x + other.width);
          }
          continue;
        }
      }
      if (claimed.has(other) || Math.abs(other.y - row.y) > row.height * .64 ||
        other.x < row.x - 1 || other.x > right + row.height * 2.15 ||
        rows.some(candidate => candidate !== row && Math.abs(candidate.y - other.y) < Math.abs(row.y - other.y) &&
          other.x >= candidate.x - 1 && other.x <= candidate.x + candidate.width + candidate.height)) continue;
      const script = (other.height < row.height * .83 || /^[®™©,.;:]$/.test(other.text)) &&
        other.x + other.width <= right + row.height * .75;
      const previousRight = Math.max(...rows.slice(Math.max(0, index - 3), index).filter(line =>
        Math.abs(line.x - row.x) < row.height * 3).map(line => line.x + line.width));
      const joined = index > 0 && role !== 'title' && Math.abs(other.y - row.y) < 1 &&
        other.x > row.x && other.x + other.width <= previousRight + row.height * .3;
      const titleTrademark = role === 'title' && /^[®™]$/.test(other.text);
      if ((!script && !joined) || (protectedLines.has(other.id) && protectedLines.get(other.id) !== 'equation' && !titleTrademark)) continue;
      claimed.add(other);
      protectedLines.delete(other.id);
      sameRow.push(other);
      right = Math.max(right, other.x + other.width);
    }
    let text = '';
    const pieces = sameRow.flatMap(line => line.pieces).sort((a, b) => a.x - b.x);
    for (const [pieceIndex,piece] of pieces.entries()) {
      const small = piece.height < row.height * .83;
      const attached = small && /^[®™©\d/\w-]+$/.test(piece.text);
      const citation = role === 'body' && referenceNumber.test(piece.text) && followsProse(piece, row, bodyPieces.get(row));
      const label = citation ? '[' + piece.text.replace(/\s/gu, '') + ']' :
        piece.text === '®' ? '®' : attached && /^\d+$/.test(piece.text) && piece.y < row.baseline
        ? piece.text.replace(/\d/g, digit => '⁰¹²³⁴⁵⁶⁷⁸⁹'[Number(digit)]) : piece.text;
      const inWord = touchesLatinLigature(pieces[pieceIndex-1],piece);
      text += `${text && !citation && !attached && !inWord && !/^[,.)%]/.test(label) ? ' ' : ''}${label}`;
    }
    texts.push(text);
    return { ...row, width: right - row.x, top: Math.min(...sameRow.map(line => line.top)),
      bottom: Math.max(...sameRow.map(line => line.bottom)) };
  });
  let text = '';
  for (const next of texts) {
    if (/[A-Za-z][-‐‑­]$/.test(text) && /^[a-z]/.test(next)) {
      const compound = keepWrappedHyphen(text.slice(0,-1),next);
      text = (compound ? text : text.slice(0, -1)) + next;
    }
    else text += `${text ? ' ' : ''}${next}`;
  }
  return { role, text: role === 'abstract' ? text.replace(abstractLabel, 'Abstract: ').trim() : text,
    displayLines, lines: [...claimed].sort((a, b) => a.y - b.y || a.x - b.x) };
}

function repairMicroGlyphs(items, fonts) {
  return items.map((item) => {
    if (!item.str?.includes('\x03') || !fonts.has(item.fontName)) return item;
    const font = fonts.get(item.fontName);
    // This Type 1 font carries H9262 (µ) in slot 3 without a usable Unicode mapping.
    // Match both the embedded font and the glyph name before replacing the code.
    if (!/(?:^|\+)Universal-GreekwithMathPi$/.test(font?.name || '') || font.differences?.[3] !== 'H9262') return item;
    return { ...item, str: item.str.replaceAll('\x03', '\u03bc'), repaired: true };
  });
}

// The text layer can lose a glyph even though the paint operator retains
// its font slot. Match a single painted glyph back to its *own* PDF origin.
export function recoverComparisonGlyphs(items, fonts, operators, ops, multiply) {
  const broken = new Map();
  for (const item of items) {
    if (item.str?.trim() !== '\ufffd' || !fonts.has(item.fontName)) continue;
    if (!broken.has(item.fontName)) broken.set(item.fontName, []);
    broken.get(item.fontName).push(item);
  }
  if (!broken.size) return items;
  const signs = new Map([['greaterequal', '≥'], ['lessequal', '≤'], ['greater', '>'], ['less', '<'],
    ['uni2265', '≥'], ['uni2264', '≤']]);
  const identity = [1, 0, 0, 1, 0, 0], stack = [], recovered = new Map();
  let matrix = identity, line = identity, font, rise = 0, atLineOrigin = false;
  for (let i = 0; i < operators.fnArray.length; i++) {
    const op = operators.fnArray[i], args = operators.argsArray[i] || [];
    if (op === ops.save || op === ops.paintFormXObjectBegin) {
      stack.push({ matrix, font, rise, line, atLineOrigin });
      if (op === ops.paintFormXObjectBegin && args[0]) matrix = multiply(matrix, args[0]);
    } else if (op === ops.restore || op === ops.paintFormXObjectEnd) {
      if (stack.length) ({ matrix, font, rise, line, atLineOrigin } = stack.pop());
    } else if (op === ops.transform) matrix = multiply(matrix, args);
    else if (op === ops.setFont) font = args[0];
    else if (op === ops.setTextRise) rise = args[0];
    else if (op === ops.beginText || op === ops.setTextMatrix) {
      line = op === ops.beginText ? identity : (args.length === 1 ? args[0] : args);
      atLineOrigin = true;
    } else if (op === ops.moveText || op === ops.setLeadingMoveText) {
      if (line) line = multiply(line, [1, 0, 0, 1, args[0], args[1]]);
      atLineOrigin = Boolean(line);
    } else if (op === ops.nextLine || op === ops.nextLineShowText || op === ops.nextLineSetSpacingShowText) {
      line = null;
      atLineOrigin = false;
    } else if (op === ops.showText || op === ops.showSpacedText) {
      const glyph = args[0]?.length === 1 ? args[0][0] : null;
      if (atLineOrigin && broken.has(font) && glyph?.unicode === '\ufffd') {
        const face = fonts.get(font), code = glyph.originalCharCode;
        const name = face.differences?.[code] || face.defaultEncoding?.[code];
        let sign = signs.get(name);
        // OMS Computer Modern math symbols encode <= and >= in octal 024/025.
        // Explicitly reencoded slots have precedence over this encoding.
        if (!name && /^(?:[A-Z]{6}\+)?(?:TeX_CM_Maths_Symbols|CMSY\d+)$/i.test(face.name)) {
          sign = ({ 20: '≤', 21: '≥' })[code];
        }
        const m = multiply(matrix, line);
        const matches = broken.get(font).filter(item =>
          Math.abs(item.transform[4] - m[4] - rise*m[2]) < .12 &&
          Math.abs(item.transform[5] - m[5] - rise*m[3]) < .12);
        if (matches.length === 1) {
          const item = matches[0];
          recovered.set(item, recovered.has(item) && recovered.get(item) !== sign ? null : sign);
        }
      }
      atLineOrigin = false;
    }
  }
  return items.map(item => recovered.get(item) ? { ...item, str: recovered.get(item), repaired: true } : item);
}

// Use one reference width so zooming cannot change paragraph IDs or which text
// is protected. Scale only the display geometry back to the current viewport.
const modelTextRoles = new Set(['abstract', 'content', 'paragraph_title', 'text']);
const displayMathRoles = new Set(['display_formula', 'formula_number']);
const modelVisualRoles = new Set([...displayMathRoles, 'image', 'chart', 'table']);

function layoutModelOwners(lines, regions, { width, height }, roles = modelTextRoles) {
  const owners = new Map();
  const boxes = regions.filter(region => region.score >= .8 && roles.has(region.role))
    .map(region => {
      const [left, top, right, bottom] = region.box;
      return { left: left * width, top: top * height, right: right * width, bottom: bottom * height, region };
    });
  for (const line of lines) {
    if (line.width <= 0) continue;
    const center = line.y - line.height * .4;
    let bestOverlap = .75;
    for (const { left, top, right, bottom, region } of boxes) {
      if (center < top || center > bottom) continue;
      const overlap = (Math.min(line.x + line.width, right) - Math.max(line.x, left)) / line.width;
      const previous = owners.get(line.id);
      if (overlap < bestOverlap || (overlap === bestOverlap && previous?.score >= region.score)) continue;
      bestOverlap = overlap;
      owners.set(line.id, region);
    }
  }
  return owners;
}

function orderModelParagraphs(paragraphs, owners) {
  const known = paragraphs.filter(block => owners.has(block.lines[0].id));
  known.sort((a, b) => owners.get(a.lines[0].id).order - owners.get(b.lines[0].id).order || a.top - b.top);
  let index = 0;
  return paragraphs.map(block => owners.has(block.lines[0].id) ? known[index++] : block);
}

export function layoutForTranslation(page, viewport, content, operators, pdfjs, modelRegions = [], captureInlineMath = false) {
  const canonical = page.getViewport({ scale: viewport.scale * 780 / viewport.width, rotation: viewport.rotation });
  const decoded = recoverComparisonGlyphs(content.items, page.commonObjs, operators, pdfjs.OPS, pdfjs.Util.transform);
  const items = repairMicroGlyphs(decoded, page.commonObjs).map(item => {
    const font = page.commonObjs?.has(item.fontName) ? page.commonObjs.get(item.fontName) : null;
    const bold = font?.bold || font?.black || /bold|black|demi|[.-]heavy/iu.test(font?.name || '');
    return bold ? { ...item, bold: true } : item;
  });
  const formulas = new Map();
  const legacyMath = items.filter(item => /^[\x00-\x08\x0b-\x1f\x7f\ufffd]+$/u.test(item.str || '')).length >= 6;
  const lines = extractLines(items, page.pageNumber, canonical, pdfjs.Util.transform, content.styles,
    modelRegions, formulas, captureInlineMath && !legacyMath);
  const art = pageGraphics(operators, canonical, pdfjs.OPS, pdfjs.Util.transform);
  if (page.pageNumber === 1) {
    // Wide connected vector regions on cover pages often contain rules and
    // colored panels behind prose. Keep real raster figures protected.
    art.regions = art.regions.filter(box => art.images.includes(box) ||
      box.right - box.left < canonical.width * .79 || box.bottom - box.top < canonical.height * .12);
  }
  const modelOwners = layoutModelOwners(lines, modelRegions, canonical);
  const visualOwners = layoutModelOwners(lines, modelRegions, canonical, modelVisualRoles);
  const backdrops = new Set(art.images.filter(box => isProseBackdrop(box, lines, modelOwners, visualOwners)));
  art.images = art.images.filter(box => !backdrops.has(box));
  art.regions = art.regions.filter(box => !backdrops.has(box));
  const protectedLines = protectedText(lines, canonical.width, canonical.height, page.pageNumber, art, modelOwners, visualOwners);
  // A wrapped final percentage belongs to its labelled list, not to an
  // independent display equation. Require the same column and line spacing.
  for (const line of lines) {
    if (protectedLines.get(line.id) !== 'equation') continue;
    const percentage = /^[+−-]?\d+(?:\.\d+)?\s*%[.]?$/.test(line.text);
    const pValue = /^[pP]\s*(?:=\s*)?[<>=≤≥]\s*\d*\.?\d+\s*\)\s*(?:\([^()]{1,32}\))?\.?$/.test(line.text);
    if (!percentage && !pValue) continue;
    const prev = lines.filter(p => !protectedLines.has(p.id) && Math.abs(p.x - line.x) < .55 * line.height &&
      Math.abs(p.height - line.height) < .15 * line.height && line.y - p.y > .75 * line.height &&
      line.y - p.y < 1.75 * line.height && (percentage ?
        /[A-Z]{2,}\s*[:=]\s*[−+-]?\d.*%.*[A-Z]{2,}\s*[:=]\s*$/.test(p.text) :
        /[a-z]{3,}.*\(\s*[rRρ][²2]?\s*=\s*[−+-]?\d*\.\d+\s*,\s*$/.test(p.text)));
    if (prev.length === 1) {
      line.continuesStatistic = prev[0].id;
      protectedLines.delete(line.id);
    }
  }
  const earlyPage = page.pageNumber <= 3;
  if (earlyPage) protectFrontMatter(lines, protectedLines, canonical.width, canonical.height, page.pageNumber);
  const hasAbstract = earlyPage && lines.some(line => abstractLabel.test(line.text) &&
    (page.pageNumber === 1 || line.y < canonical.height * .45));
  const regions = hasAbstract ? firstPageRegions(lines, protectedLines, canonical.width, art, modelOwners) : [];
  const ordered = orderModelParagraphs(
    paragraphsFromLines(lines, canonical.width, protectedLines, regions, modelOwners), modelOwners);
  const paragraphs = columnContinuationBlocks(ordered, canonical.width, canonical.height);
  const assignedLines = new Set(paragraphs.flatMap(block => block.lines.map(line => line.id)));
  // A body line can disappear before the model ever sees it. Report prose
  // without an owner, including prose mistakenly classified as an equation.
  const unmappedProse = lines.filter(line => {
    if (assignedLines.has(line.id)) return false;
    const reason = protectedLines.get(line.id);
    const words = line.text.match(/\b[A-Za-z]{2,}\b/g) || [];
    const expectedProse = modelOwners.get(line.id)?.score >= .9 && !visualOwners.has(line.id) &&
      /^(?:table|table note|figure artwork|figure label|references)$/.test(reason || '');
    return words.length >= 4 && (!reason || expectedProse || (reason === 'equation' &&
      words.length >= 6 && /\b(?:the|and|was|were|with|from|that)\b/i.test(line.text)));
  });
  const scale = viewport.width / canonical.width;
  if (scale !== 1) {
    for (const line of lines) {
      for (const key of ['x', 'y', 'baseline', 'width', 'height', 'top', 'bottom']) line[key] *= scale;
    }
    for (const block of paragraphs) {
      for (const key of ['x', 'top', 'width', 'height', 'fontSize']) block[key] *= scale;
      for (const line of block.displayLines || []) {
        for (const key of ['x', 'y', 'baseline', 'width', 'height', 'top', 'bottom']) line[key] *= scale;
      }
    }
  }
  const artwork = art.images.map(({ left, right, top, bottom }) => ({
    left: left * scale, right: right * scale, top: top * scale, bottom: bottom * scale,
  }));
  for (const formula of formulas.values()) {
    formula.box = formula.box.map(edge => edge * scale);
    formula.glyphs = [formula.box];
  }
  const referencesOnly = !paragraphs.length && [...protectedLines.values()].includes('references');
  return { lines, paragraphs, protectedLines, artwork, unmappedProse, referencesOnly, formulas };
}
