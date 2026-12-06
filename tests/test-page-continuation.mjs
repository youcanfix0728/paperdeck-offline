import assert from 'node:assert/strict';
import test from 'node:test';
import { continuationBlocks, pageContinuation } from '../public/page-continuation.js';

const block = (id, text, y, role) => ({ id, text, x: 70, role,
  lines: [{ width: 430, top: y, bottom: y + 16 }] });
const page = (...paragraphs) => ({ width: 780, height: 1000, layout: { paragraphs } });

test('a figure caption is skipped and the two arms retain the same rate sentence', () => {
  const a = block('last', 'Follow-up rates were 61.9% in the intervention group and 52.6%', 890);
  const caption = block('figure', 'Fig 4. Findings shown in the panel.', 570);
  const b = block('start', 'in the control group, respectively (p < 0.05). Baseline values were similar.', 710);
  const pair = pageContinuation(page(a), page(caption,b));
  assert.ok(pair);
  assert.equal(pair.incoming, b.id);
  assert.match(continuationBlocks([a], pair)[0].text, /52\.6% in the control group/);
  assert.equal(continuationBlocks([b], null, pair, true)[0].text, 'Baseline values were similar.');
  assert.match(continuationBlocks([b], null, pair, false)[0].text, /^Follow-up rates were 61\.9%/);
});

test('a completed sentence, new section or local math tile does not imply a join', () => {
  const rhs = page(block('next','in this group, the value remained stable.',130));
  assert.equal(pageContinuation(page(block('left','The analysis was completed.',880)),rhs),null);
  assert.equal(pageContinuation(page(block('left','The outcome was estimated using PXM0001 in',880)),rhs),null);
  const heading = block('heading','Additional analysis',100,'section-heading');
  assert.equal(pageContinuation(page(block('left','The outcome was assessed in',880)),
    page(heading,...rhs.layout.paragraphs)),null);
});

test('wrapping a word across a page does not leave broken syllables', () => {
  const left = block('left','Our initial results suggest an alternative understand-',900);
  const next = block('right','ing of group proportions was useful.',90);
  assert.match(pageContinuation(page(left),page(next)).completed,/understanding/);
});

test('a fully carried paragraph becomes a reference only after the paired text is available', () => {
  const left = block('left','The observed changes remained consistent in the',900);
  const right = block('right','comparison groups in both experiments.',94);
  const pair = pageContinuation(page(left),page(right));
  assert.equal(continuationBlocks([right], null, pair, true)[0].continuationCue, true);
  assert.match(continuationBlocks([right], null, pair, false)[0].text,/observed changes remained/);
});
