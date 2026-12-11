import { keepWrappedHyphen } from './pdf-inline.js';

// Keep the PDF's original boxes. Only the translation inputs span page edges.
const endOfSentence = /[.!?](?:["”’)\]]|\s*\[[\d,– -]+\])*(?=\s+(?:[A-Z“"]|\d+[.)]\s)|\s*$)/g;
const abbreviation = /\b(?:[A-Z]|et al|e\.g|i\.e|Fig|Eq|No|Ref|Dr|vs)\.$/i;
const pageLinkedMath = /\bPXM\d{4}\b|[\x00-\x08\x0b-\x1f\ufffd∑∫]|[_^]\{/u;
const connective = /\b(?:a|an|the|and|or|with|of|in|for|between|than|to|from|by|as|was|were|is|are|which|that|using|across|among)\s*$/i;
const dependentStart = /^(?:[a-z]|[,;])/u;

function sentenceBoundaries(text) {
  return [...text.matchAll(endOfSentence)].filter(match =>
    !abbreviation.test(text.slice(0, match.index + 1)))
    .map(match => match.index + match[0].length);
}

function paragraphEdge(layout, width, edge) {
  if (layout.referencesOnly) return null;
  const prose = layout.paragraphs.filter(block => !block.role || block.role === 'body' || block.role === 'abstract')
    .filter(block => !/^(?:(?:fig(?:ure)?|table)\s+\w+\s*[:.])/i.test(block.text) && !/^(?:FIGURE|TABLE)\s+\d+\b/.test(block.text) &&
      block.lines.some(line => line.width >= width * .24) &&
      (block.text.match(/\b[A-Za-z]{2,}\b/g) || []).length >= 4);
  return edge === 'start' ? prose[0] : prose.at(-1);
}

export function columnContinuationBlocks(paragraphs, width, height) {
  const updated = [...paragraphs];
  for (let i = 1; i < paragraphs.length; i++) {
    const left = updated[i - 1], right = paragraphs[i];
    if ((left.role && left.role !== 'body') || (right.role && right.role !== 'body') ||
        left.x + left.width > right.x - width * .02 ||
        right.x - left.x < width * .28 || right.top >= left.top ||
        left.lines.at(-1).bottom < height * .72 || right.top > height * .62 ||
        Math.abs(left.fontSize - right.fontSize) > left.fontSize * .18) continue;
    const split = sentenceBoundaries(left.text).at(-1);
    if (!split || split >= left.text.length || !/^[a-z]{2,}\s/u.test(right.text)) continue;
    const tail = left.text.slice(split).trim();
    const end = sentenceBoundaries(right.text)[0];
    // A text-only tail may move into the next column. A tile anchored in the
    // old column cannot move with it. Require a clear syntactic dependency.
    if (!end || tail.length > 550 || end > 550 ||
        !connective.test(tail) || pageLinkedMath.test(tail)) continue;
    const receiver = right.id + '-column-context';
    updated[i - 1] = { ...left, id: left.id + '-column-head',
      text: left.text.slice(0, split).trimEnd(), sourceText: left.text, columnTailAt: receiver };
    updated[i] = { ...right, id: receiver, text: tail + ' ' + right.text, sourceText: right.text };
  }
  return updated;
}

export function pageContinuation(left, right) {
  if (!left?.layout || !right?.layout) return null;
  const last = paragraphEdge(left.layout, left.width, 'end');
  const first = paragraphEdge(right.layout, right.width, 'start');
  if (!last || !first || last.lines.at(-1).bottom < left.height * .73 ||
      first.lines[0].top > right.height * .81) return null;
  // A heading above the candidate starts a new section even if the previous
  // page contains a fragment that looks incomplete.
  if (right.layout.paragraphs.some(block => block.role === 'section-heading' &&
      block.lines[0].top < first.lines[0].top && Math.abs(block.x - first.x) < right.width * .12)) return null;
  const leftText = last.text.trim(), rightText = first.text.trim();
  const boundaries = sentenceBoundaries(leftText);
  const tail = leftText.slice(boundaries.at(-1) || 0).trim();
  const end = sentenceBoundaries(rightText)[0];
  if (!tail || !end || tail.length > 550 || end > 550 ||
      (!dependentStart.test(rightText) && !connective.test(tail) && !/[,\u00ad–-]$/.test(tail)) ||
      /^[•*–]|^[a-z][.)]\s|^\(?\d+[.)]\s/i.test(rightText) || pageLinkedMath.test(tail + rightText.slice(0, end))) return null;
  const prefix = rightText.slice(0, end);
  const wrap = /[a-z][-\u00ad‐]$/i.test(tail) && /^[a-z]/.test(prefix);
  const keepHyphen = wrap && keepWrappedHyphen(tail.slice(0,-1),prefix);
  const stem = wrap && !keepHyphen ? tail.slice(0, -1) : tail;
  return { outgoing: last.id, incoming: first.id, prefix, tail,
    completed: stem + (wrap ? '' : ' ') + prefix };
}

export function continuationBlocks(paragraphs, outgoing, incoming, carried) {
  return paragraphs.map(block => {
    let text = block.text.trim();
    let id = block.id;
    let cue = false;
    if (incoming?.incoming === id && text.startsWith(incoming.prefix)) {
      if (carried) {
        text = text.slice(incoming.prefix.length).trim();
        cue = !text;
        id += '-continued';
      } else {
        text = incoming.completed + text.slice(incoming.prefix.length);
        id += '-context';
      }
    }
    if (outgoing?.outgoing === block.id && text.endsWith(outgoing.tail)) {
      text = text.slice(0, -outgoing.tail.length) + outgoing.completed;
      id += '-joined';
    }
    return id === block.id ? block : { ...block, id, text, continuationCue: cue };
  });
}
