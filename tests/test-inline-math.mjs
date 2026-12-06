import assert from 'node:assert/strict';
import test from 'node:test';
import { extractLines } from '../public/pdf-layout.js';

test('inline formula glyphs share the prose baseline and stay out of display math', () => {
  const item = (str, x, y, width, size = 12) => ({
    str, width, transform: [size, 0, 0, size, x, y],
  });
  const region = (role, x0, y0, x1, y1) => ({
    role, score: .95, box: [x0, y0, x1, y1].map(edge => edge / 200),
  });
  const items = [
    item('Choose', 10, 45, 31),
    item('B = A', 44, 45, 25),
    item('−T', 69, 39, 9, 7),
    item('for all keys.', 82, 45, 55),
    item('When', 10, 66, 25),
    item('ϵ >', 38, 66, 15),
    item('0', 56, 66, 6),
    item('use this bound.', 65, 66, 62),
    item('X = Y', 60, 98, 25),
  ];
  const regions = [
    region('text', 8, 27, 180, 71),
    region('inline_formula', 43, 33, 78, 48),
    region('inline_formula', 58, 84, 87, 101),
    region('display_formula', 55, 81, 90, 104),
  ];
  const formulas = new Map();
  const viewport = { width: 200, height: 200, scale: 1 };
  const lines = extractLines(items, 1, viewport, (_, matrix) => matrix, {}, regions, formulas);
  assert.deepEqual(lines.map(line => line.text), [
    'Choose PXM0001 for all keys.',
    'When PXM0002 use this bound.',
    'X = Y',
  ]);
  assert.deepEqual([...formulas.values()].map(formula => formula.alt), ['B = A −T', 'ϵ > 0']);
  assert.ok(formulas.get('PXM0001').box[1] < 39);
});

test('a formula region containing only a variable base leaves its subscript attached', () => {
  const item = (str, x, y, width, size = 12) => ({
    str, width, transform: [size, 0, 0, size, x, y],
  });
  const items = [item('where', 10, 45, 28), item('K', 41, 45, 8),
    item('p', 50, 47, 4, 7), item('denotes the coefficient.', 58, 45, 120)];
  const regions = [{role: 'text', score: .95, box: [.04, .14, .95, .28]},
    {role: 'inline_formula', score: .95, box: [.20, .17, .247, .23]}];
  const formulas = new Map();
  const lines = extractLines(items, 1, {width: 200, height: 200, scale: 1},
    (_, matrix) => matrix, {}, regions, formulas);
  assert.equal(formulas.size, 0);
  assert.deepEqual(lines.map(line => line.text), ['where K_{p} denotes the coefficient.']);
});
