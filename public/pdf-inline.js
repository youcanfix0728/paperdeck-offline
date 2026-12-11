const scripts = /^[+−-]?[0-9]{1,3}(?:\s*[,–−-]\s*[0-9]{1,3})*$/u;
const trademark = /^[®™]$/u;
const star = /^[∗*]$/u;
const subscript = /^(?:[A-Za-z]{1,5}(?:\s*_\s*[A-Za-z0-9]{1,7})+|0[-–]inf|max|min|1\/2)$/u;
const exponentBase = /(?:\b(?:mm|cm|m|kg|L|min|h|s|R|r|10)|\b\d+\s*×\s*10)$/u;
const pkParameter = /\b(?:AUC|C|T|t)$/u;
const namedSubscripts = new Map([
  ['F', ['RBV']], ['K', ['CA', 'HA', 'EHA', 'LA']],
  ['Q', ['organ', 't']], ['V', ['blood', 't']], ['N', ['macrophages']],
  ['MPS', ['release']], ['CL', ['li']], ['R', ['b']], ['σ', ['lymph']],
]);
const variable = /(?:^|[\s(;,])([A-Za-zσ][A-Za-z0-9]{0,4})$/u;
const letterSubscript = /^[A-Za-z][A-Za-z0-9,]{0,7}$|^[A-Za-z][A-Za-z0-9]{0,11}(?:\s*_\s*[A-Za-z0-9]{1,7}){1,3}$/u;

// Preserve lexical hyphens in a wrapped compound without retaining a
// typesetter's discretionary split within an ordinary word.
export function keepWrappedHyphen(stem, next) {
  return /^[A-Z]/u.test(next) || /\b(?:high|low|non|dose|time|pH|self|well|fibrosarcoma)$/iu.test(stem) ||
    /[a-z]{2,}[-‐‑](?:to|by|of|in|on|and|at)$/iu.test(stem) ||
    /[a-z]{4,}$/iu.test(stem) && /^(?:related|dependent|specific|mediated|based|adjusted)\b/iu.test(next);
}

function recoverInlineRatio(row, available) {
  if (!/\p{L}{3}.*\s[A-Z]$/u.test(row.text)) return null;
  const base = row.pieces.at(-1);
  if (!/^[A-Z]$/.test(base.text)) return null;
  const end = part => part.x + part.width;
  const near = (line, x) => Math.abs(line.x - x) <= row.height * .26;
  const neighbors = available.filter(line => line.x >= end(base) - row.height * .25 &&
    line.x - end(base) <= row.height * 10 && Math.abs(line.baseline - row.baseline) < row.height * .7);
  const scriptAfter = x => neighbors.flatMap(line => line.pieces.map(piece => ({ line, piece }))).find(({ line, piece }) =>
    near(piece, x) && piece.y - row.baseline >= row.height * .18 && piece.y - row.baseline <= row.height * .51 &&
    /^\w+(?:,\w+)+$/u.test(piece.text) && line.height <= row.height * .84);
  const first = scriptAfter(end(base));
  if (!first) return null;
  const onBaseline = (x, pattern) => neighbors.find(line => near(line, x) && pattern.test(line.text) &&
    Math.abs(line.baseline - row.baseline) < row.height * .10);
  const divide = onBaseline(end(first.piece), /^\/\s*[A-Za-z]{1,4}$/u);
  if (!divide) return null;
  const second = scriptAfter(end(divide));
  if (!second) return null;
  const equals = onBaseline(end(second.piece), /^=\s*[A-Za-z]{1,4}$/u);
  if (!equals) return null;
  const third = scriptAfter(end(equals));
  if (!third) return null;
  const comma = onBaseline(end(third.piece), /^,$/u);
  const citation = neighbors.find(line => near(line, end(comma || third.piece)) && scripts.test(line.text) &&
    row.baseline - line.baseline > row.height * .17 && line.height < row.height * .84);
  const tokens = inlinePieceTokens(row.pieces.slice(0, -1), row.baseline, row.height);
  const equation = `${base.text}_{${first.piece.text}} / ${divide.text.replace(/^\/\s*/, '')}_{${second.piece.text}} = ${equals.text.replace(/^=\s*/, '')}_{${third.piece.text}}`;
  tokens.push({ x: base.x, text: equation + (comma ? ',' : '') + (citation ? ` [${citation.text}]` : '') });
  return { tokens, extras: [...new Set([first.line, divide, second.line, equals, third.line, comma, citation].filter(Boolean))] };
}

function rejoinScriptRows(lines, protectedLines) {
  const rows = new Map(), claimed = new Set();
  const byX = [...lines].sort((a, b) => a.x - b.x);
  for (const row of lines) {
    if (claimed.has(row.id) || protectedLines.has(row.id)) continue;
    const ratio = /\s[A-Z]$/.test(row.text) ? recoverInlineRatio(row, byX.filter(line =>
      line !== row && !claimed.has(line.id) && protectedLines.get(line.id) === 'equation')) : null;
    if (ratio) {
      for (const line of ratio.extras) claimed.add(line.id);
      rows.set(row.id, { ...row, ...ratio, text: joinPdfTokens(ratio.tokens), reconstructed: true, stitched: true,
        width: Math.max(row.x + row.width, ...ratio.extras.map(line => line.x + line.width)) - row.x,
        top: Math.min(row.top, ...ratio.extras.map(line => line.top)),
        bottom: Math.max(row.bottom, ...ratio.extras.map(line => line.bottom)) });
      continue;
    }
    const extras = [], scripts = [];
    const pieces = [...row.pieces];
    for (let index = 0; index < pieces.length; index++) {
      const base = pieces[index];
      const symbol = variable.exec(base.text.normalize('NFKC'))?.[1];
      if (!symbol || !/^(?:[A-Z][A-Za-z0-9]?|[a-zσ]|AUC|fu)$/u.test(symbol)) continue;
      const mathBase = /^[\u{1d400}-\u{1d7ff}]$/u.test(base.text);
      const edge = base.x + base.width;
      const available = line => line !== row && !claimed.has(line.id) && !rows.has(line.id) && !extras.includes(line);
      const script = byX.find(line => available(line) && !/^PXM\d{4}$/.test(line.text) &&
        (protectedLines.get(line.id) === 'equation' || !protectedLines.has(line.id)) &&
        line.x >= edge - row.height * .17 && line.x <= edge + row.height * .18 && line.height <= row.height * .81 &&
        line.baseline - row.baseline >= row.height * (mathBase ? .13 : .18) && line.baseline - row.baseline <= row.height * .49 &&
        (letterSubscript.test(line.text.replace(/\s*,\s*/gu, ',')) || /^[0-9]{1,3}$/u.test(line.text) ||
          (symbol === 'AUC' && /^\d{1,3}\s*[-–]\s*\d{1,3}$/u.test(line.text))));
      if (!script) continue;
      const end = script.x + script.width;
      const next = pieces[index + 1];
      const touches = piece => piece.x >= end - row.height * .20 && piece.x <= end + row.height * .50;
      const continuation = next ? null : byX.find(line => available(line) &&
        (!protectedLines.has(line.id) || protectedLines.get(line.id) === 'equation') &&
        !/[=∂∑∫√≈≤≥×÷+⋅]/u.test(line.text) && /(?:[A-Za-z]{2,}|^[,.!?;:]\s*(?:[A-Z])?$)/u.test(line.text) && touches(line) &&
        Math.abs(line.baseline - row.baseline) <= row.height * .11 && Math.abs(line.height - row.height) <= row.height * .17);
      const terminalScript = !next && /[A-Za-z]{3,}/u.test(row.text) && /,/.test(script.text) &&
        Math.abs(script.x - edge) <= row.height * .13;
      if (!terminalScript && !continuation && (!next || !touches(next))) continue;
      // A lone variable may start a prose row if its script leads straight
      // into prose, or a row of comma-separated parameters.
      if (!/[A-Za-z]{3,}/.test(row.text) && !continuation && !scripts.length && !/^[,;:]$/.test(next?.text)) continue;
      const suffix = script.text.replace(/\s+/g, '').replace('–', '-');
      scripts.push({ part: base, text: `_{${suffix}}` });
      extras.push(script);
      if (continuation) {
        pieces.push(...continuation.pieces);
        extras.push(continuation);
      }
    }
    if (!scripts.length) continue;
    for (const item of extras) claimed.add(item.id);
    const tokens = inlinePieceTokens(pieces, row.baseline, row.height);
    for (const script of scripts) {
      const token = tokens.find(item => item.x === script.part.x);
      if (token) token.text += script.text;
    }
    rows.set(row.id, { ...row, text: joinPdfTokens(tokens), extras, pieces, tokens, reconstructed: true,
      stitched: true,
      width: Math.max(row.x + row.width, ...extras.map(line => line.x + line.width)) - row.x,
      top: Math.min(row.top, ...extras.map(line => line.top)), bottom: Math.max(row.bottom, ...extras.map(line => line.bottom)) });
  }
  return { rows, claimed };
}

export function joinPdfTokens(tokens) {
  let text = '';
  for (const token of tokens) {
    text += (text && !token.inline && !/^[.,;:%)]/.test(token.text) ? ' ' : '') + token.text;
  }
  return text;
}

// Some embedded fonts put a single Latin ligature in its own text run.
// PDF.js may already return the expanded letters ("fi") as a separate item.
// Decide each boundary on the original glyph positions, before inserting a space.
export function touchesLatinLigature(left, right) {
  if (!left || !right || left.formula || right.formula || left.script || right.script ||
      left.trailingSpace || right.leadingSpace) return false;
  const fragment = /^(?:f[fil]|ff[il]|st)$/u;
  if (!(fragment.test(right.text) && /[a-z]{2}$/u.test(left.text) ||
        fragment.test(left.text) && /^[a-z]{2}/u.test(right.text))) return false;
  const em = Math.min(left.height, right.height), gap = right.x - left.x - left.width;
  return Math.abs(left.y - right.y) <= em * .08 && Math.abs(left.height - right.height) <= em * .14 &&
    gap >= -em * .1 && gap <= em * .095;
}

export function inlinePieceTokens(pieces, baseline, height) {
  const tokens = [];
  for (let index = 0; index < pieces.length; index++) {
    const piece = pieces[index];
    if (piece.script) {
      tokens.push({ x: piece.x, text: piece.script, inline: true });
      continue;
    }
    const previous = pieces[index - 1];
    const base = previous?.text.normalize('NFKC');
    const offset = piece.y - baseline;
    const gap = previous ? piece.x - previous.x - previous.width : Infinity;
    if (/^[A-Za-zσ]$/u.test(base || '') && piece.height <= height * .84 && offset > height * .13 &&
        offset < height * .46 && gap >= -height * .14 && gap < height * .32) {
      const next = pieces[index + 1];
      const dotSubscript = /^[⋅·]$/u.test(piece.text) && next && /^[a-z]$/i.test(next.text) &&
        Math.abs(next.y - piece.y) < height * .07 && next.x - piece.x - piece.width < height * .22;
      if (/^[A-Za-z0-9]$/u.test(piece.text) || dotSubscript) {
        const suffix = dotSubscript ? piece.text + next.text : piece.text;
        tokens.push({ x: piece.x, text: `_{${suffix}}`, inline: true });
        if (dotSubscript) index++;
        continue;
      }
    }
    const decimal = previous && /\d\.$/.test(previous.text) && /^\d+[),]/.test(piece.text) &&
      !previous.trailingSpace && !piece.leadingSpace && Math.abs(previous.y - piece.y) < height * .08 &&
      Math.abs(piece.x - previous.x - previous.width) < height * .10;
    tokens.push({ x: piece.x, inline: decimal || touchesLatinLigature(previous, piece),
      text: /^[A-Za-zσ]$/u.test(piece.text.normalize('NFKC')) ? piece.text.normalize('NFKC') : piece.text });
  }
  return tokens;
}

function scriptText(fragment, previous, row) {
  const value = fragment.text.replace(/\s+/g, '');
  if (trademark.test(value)) return value;
  const base = variable.exec(previous)?.[1];
  if (star.test(value) && base && fragment.baseline < row.baseline) return '∗';
  if (fragment.baseline > row.baseline && base &&
      (subscript.test(value) || namedSubscripts.get(base)?.includes(value))) return `_{${value}}`;
  const vectorPower = /^[xyz]$/i.test(previous) && /^[1-9]$/.test(value) &&
    row.pieces.some(piece => /^[,…)\]]/.test(piece.text) && piece.x >= fragment.x &&
      piece.x - fragment.x - fragment.width <= row.height * .7);
  const mathPower = /[\u{1d400}-\u{1d7ff}]$/u.test(previous) && row.pieces.some(piece => /[OΘΩ]\($/u.test(piece.text));
  if (fragment.baseline < row.baseline && (exponentBase.test(previous) || vectorPower || mathPower) && /^[+−-]?[0-9]+$/.test(value)) {
    return [...value].map(char => /[0-9]/.test(char) ? '⁰¹²³⁴⁵⁶⁷⁸⁹'[Number(char)] : char === '+' ? '⁺' : '⁻').join('');
  }
  if (fragment.baseline > row.baseline && pkParameter.test(previous) && scripts.test(fragment.text)) return value;
  if (fragment.baseline < row.baseline && /[a-z\d).,;:]$/i.test(previous) && scripts.test(fragment.text)) {
    return `${/[.!?]$/.test(previous) ? '' : ' '}[${value.replaceAll('−', '–')}]`;
  }
  return null;
}

// Preserve notation sent to translation and the exact source rectangles used by
// its replacement. A standalone equation, figure label or superscript without
// a geometrically adjacent word remains on the original canvas.
export function repairInlineNotation(lines, protectedLines) {
  const geometry = rejoinScriptRows(lines, protectedLines);
  lines = lines.filter(line => !geometry.claimed.has(line.id));
  const unprotected = lines.filter(line => !protectedLines.has(line.id) && line.pieces.length > 0);
  const prose = unprotected.filter(line => {
    const { text, width, height } = geometry.rows.get(line.id) || line;
    const words = (text.match(/\b[a-z]{3,}\b/gi) || []).length;
    return words >= 4 || /(?:\bwhere\s+|;\s*)[A-Za-z][A-Za-z0-9]{0,4}$/u.test(text) ||
      (/[.!?,;:]$/.test(text) && words >= 2) ||
      (namedSubscripts.has(variable.exec(text)?.[1]) && /\p{L}{3}/u.test(text)) ||
      (width >= height * 4 && /\b(?:[munµμ]?g|[munµμ]?[Ll])\s*\/\s*(?:[cm]?m|h\s*\/\s*[cm]?m)\b/i.test(text));
  });
  const proseStarts = new Set(prose);
  const citationRows = unprotected.filter(line => !proseStarts.has(line) &&
    /[A-Za-z]{4,}/.test(line.text) && !/[=+∑∫√≥≤]/u.test(line.text) &&
    prose.some(previous => line.y > previous.y && line.y - previous.y <= line.height * 1.55 &&
      Math.abs(line.x - previous.x) <= line.height * .85));
  const fragments = new Map();
  const knownLabels = new Set([...namedSubscripts.values()].flat());
  for (const inline of lines) {
    const protection = protectedLines.get(inline.id);
    if (protection && protection !== 'equation') continue;
    const grouped = inline.pieces?.length > 1 && inline.pieces.every(piece => /^[+−-]\d{1,3}$/u.test(piece.text));
    const named = knownLabels.has(inline.text);
    if (!grouped && !named && !scripts.test(inline.text) && !trademark.test(inline.text) && !star.test(inline.text) &&
      !subscript.test(inline.text.replace(/\s/g, ''))) continue;
    const candidates = grouped ? inline.pieces.map(piece => ({ ...piece, baseline: piece.y })) : [inline];
    let match;
    for (const row of scripts.test(inline.text) && !grouped ? prose.concat(citationRows) : prose) {
      const joined = geometry.rows.get(row.id) || row;
      const dy = Math.abs(inline.baseline - row.baseline);
      const trailingBase = variable.exec(row.text)?.[1];
      const tail = trailingBase && (subscript.test(inline.text.replace(/\s/g, '')) ||
        namedSubscripts.get(trailingBase)?.includes(inline.text));
      // Publisher PDFs often put reference numbers in smaller raised spans
      // next to a word, a version number, or the end of a sentence.
      const raisedNumber = scripts.test(inline.text) && inline.baseline < row.baseline;
      if (!raisedNumber && !proseStarts.has(row)) continue;
      const suffix = tail ? (named ? 4.1 : 3.2) : raisedNumber ? 3 : .9;
      const referenceRange = raisedNumber && /[,–−-]/u.test(inline.text);
      const widthLimit = named ? 4.1 : referenceRange ? 3.35 : 2.6;
      if (inline === row || inline.height > row.height * .84 || (!grouped && inline.width > row.height * widthLimit) ||
        dy < row.height * .14 || dy > row.height * (raisedNumber ? .78 : .63) || inline.x < row.x + row.height ||
        inline.x + inline.width > joined.x + joined.width + row.height * suffix) continue;
      const rendered = candidates.map(fragment => {
        const left = joined.pieces.filter(piece =>
          piece.x < fragment.x && piece.x + piece.width <= fragment.x + row.height * .14).at(-1);
        if (!left || fragment.x - (left.x + left.width) > row.height * .46) return null;
        const text = scriptText(fragment, left.text.trimEnd(), row);
        if (!text || (grouped && !/^[⁺⁻⁰¹²³⁴⁵⁶⁷⁸⁹]+$/u.test(text))) return null;
        return { x: fragment.x, text, inline: true, left };
      });
      if (rendered.some(value => !value) || new Set(rendered.map(value => value.left)).size !== rendered.length ||
        (match && dy >= match.dy)) continue;
      match = { row, inline, rendered, dy };
    }
    if (match) {
      const group = fragments.get(match.row) || [];
      group.push(match);
      fragments.set(match.row, group);
    }
  }
  const inlineRows = geometry.rows;
  const attached = geometry.claimed;
  for (const [row, items] of fragments) {
    const reconstructed = geometry.rows.get(row.id);
    const extras = [...(reconstructed?.extras || []), ...items.map(item => item.inline)];
    for (const line of extras) attached.add(line.id);
    const tokens = reconstructed?.tokens || inlinePieceTokens(row.pieces, row.baseline, row.height);
    for (const item of items) tokens.push(...item.rendered);
    const text = joinPdfTokens(tokens.sort((a, b) => a.x - b.x));
    inlineRows.set(row.id, {
      ...row, text, extras, reconstructed: reconstructed?.reconstructed, stitched: reconstructed?.stitched,
      width: Math.max(row.x + row.width, ...extras.map(line => line.x + line.width)) - row.x,
      top: Math.min(row.top, ...extras.map(line => line.top)),
      bottom: Math.max(row.bottom, ...extras.map(line => line.bottom)),
    });
  }
  for (const [row, items] of fragments) {
    if (attached.has(row.id)) continue;
    const tail = items.map(item => item.inline).filter(inline => inline.x >= row.x + row.width - .3 * row.height).at(-1);
    if (!tail) continue;
    const end = tail.x + tail.width;
    const next = lines.find(line => line !== row && !attached.has(line.id) && !protectedLines.has(line.id) &&
      /[\p{L}]{2}/u.test(line.text) && Math.abs(line.y - row.y) <= row.height * .08 &&
      line.x >= end - .2 * row.height && line.x <= end + .7 * row.height &&
      Math.abs(line.height - row.height) <= .18 * row.height);
    if (!next) continue;
    const repaired = inlineRows.get(row.id);
    const following = inlineRows.get(next.id) || next;
    repaired.text += /^[.,;:%)]/.test(following.text) ? following.text : ' ' + following.text;
    repaired.width = Math.max(repaired.x + repaired.width, following.x + following.width) - repaired.x;
    repaired.top = Math.min(repaired.top, following.top);
    repaired.bottom = Math.max(repaired.bottom, following.bottom);
    repaired.extras.push(next, ...(following.extras || []));
    attached.add(next.id);
  }
  return { inlineRows, attached };
}
