import assert from 'node:assert/strict';
import test from 'node:test';
import { protectedText } from '../public/pdf-protection.js';
import { extractLines, isFormula, paragraphsFromLines } from '../public/pdf-layout.js';

function line(id, text, x, y, width) {
  const height = 12;
  const piece = { text, x, y, width, height };
  return { ...piece, id, page: 7, baseline: y, top: y - height, bottom: y + 2, pieces: [piece] };
}

const textRegion = { role: 'text', score: .98 };

test('a References table header cannot suppress the right-column body', () => {
  const header = line('heading', 'References', 416, 82, 83);
  const study = line('body', 'The model predicted the mean concentrations.', 310, 245, 223);
  const table = { left: 45, right: 540, top: 60, bottom: 200 };
  const lines = [header, study];
  const protectedLines = protectedText(lines, 580, 760, 7, { regions: [table], rules: [] });
  assert.equal(protectedLines.get(header.id), 'figure artwork');
  assert.ok(paragraphsFromLines(lines, 580, protectedLines).some(block => block.text === study.text));

  const modelOnly = protectedText(lines, 580, 760, 7, { regions: [], rules: [] },
    new Map([[study.id, textRegion]]), new Map([[header.id, { role: 'table', score: .98 }]]));
  assert.ok(!modelOnly.has(study.id));
});

test('a reference section retains its entries after a genuine heading', () => {
  const previous = line('body', 'The cohort was followed for one year.', 40, 230, 229);
  const heading = line('heading', 'References', 40, 290, 83);
  const reference = line('ref', '1. Smith A. Cohort monitoring. 2024;15:8.', 40, 313, 245);
  const result = protectedText([previous, heading, reference], 580, 760, 7, { regions: [], rules: [] });
  assert.ok(!result.has(previous.id));
  assert.equal(result.get(reference.id), 'references');
});

test('body text inside a vector bounding box remains eligible, while image text stays protected', () => {
  const vectorProse = line('prose', 'The trial compared the two groups at baseline.', 43, 210, 320);
  const diagramText = line('diagram', 'Adults screened for the trial', 45, 333, 180);
  const vector = { left: 45, right: 400, top: 190, bottom: 240 };
  const raster = { left: 39, right: 350, top: 299, bottom: 359 };
  const bodyOwners = new Map([[vectorProse.id, textRegion], [diagramText.id, textRegion]]);
  const protectedLines = protectedText([vectorProse, diagramText], 580, 760, 7,
    { regions: [vector, raster], images: [raster], rules: [] }, bodyOwners);
  assert.ok(!protectedLines.has(vectorProse.id));
  assert.equal(protectedLines.get(diagramText.id), 'figure artwork');
  const geometryOnly = protectedText([vectorProse], 580, 760, 7,
    { regions: [{ ...vector, right: 120 }], rules: [] });
  assert.ok(!geometryOnly.has(vectorProse.id));
});

test('display math includes standalone operands without absorbing the explanation', () => {
  const operand = line('operand', 'VTKp', 400, 250, 33);
  const variable = line('definition', 'Where VT denotes the volume in liters.', 300, 277, 215);
  const lines = [operand, variable];
  const protectedLines = protectedText(lines, 580, 760, 3, { regions: [], rules: [] },
    new Map([[variable.id, textRegion]]), new Map([[operand.id, { role: 'display_formula', score: .95 }]]));
  assert.equal(protectedLines.get(operand.id), 'display equation');
  assert.equal(paragraphsFromLines(lines, 580, protectedLines)[0].text, variable.text);
});

test('prose joins across justified spacing and a nearby mixed-size baseline without merging columns', () => {
  const item = (str, x, y, width, size = 12) => ({ str, width, transform: [size, 0, 0, size, x, y] });
  const items = [item('The', 60, 220, 20), item('function', 108, 220, 44), item('was used.', 180, 220, 48),
    item('in liters for all tissues.', 530, 223.5, 127), item('The volume is measured', 400, 225.2, 130, 8)];
  const body = [{ role: 'text', score: .98, box: [.05, .2, .4, .4] },
    { role: 'text', score: .98, box: [.5, .2, .95, .4] }];
  const lines = extractLines(items, 3, { width: 780, height: 800, scale: 1 }, (_, matrix) => matrix, {}, body);
  assert.deepEqual(lines.map(l => l.text), ['The function was used.', 'The volume is measured in liters for all tissues.']);
});

test('a wrapped word rejoins when the PDF separates its hyphen from the first syllable', () => {
  const lines = [line('first', 'The trial covered mod -', 40, 210, 152),
    line('second', 'erate hypertension in adults.', 40, 225, 174)];
  const [block] = paragraphsFromLines(lines, 580);
  assert.equal(block.text, 'The trial covered moderate hypertension in adults.');
});


test('a signed result in a sentence stays prose, while a standalone equation stays protected', () => {
  assert.equal(isFormula('values were − 0.11, 0.76 and 1.41, respectively.'), false);
  assert.equal(isFormula('y = − 0.11 x'), true);
  const result = line('result', 'values were − 0.11, 0.76 and 1.41, respectively.', 30, 221, 235);
  const lines = [result];
  assert.ok(!protectedText(lines, 580, 760, 6, { regions: [], rules: [] }).has(result.id));
});

test('a publisher summary heading is not figure ink when backed by a decorative vector', () => {
  const heading = line('summary', 'Author summary', 208, 280, 137);
  const vector = { left: 195, right: 450, top: 255, bottom: 305 };
  const region = new Map([[heading.id, { role: 'paragraph_title', score: .95 }]]);
  const result = protectedText([heading], 580, 760, 2, { regions: [vector], rules: [] }, region);
  assert.ok(!result.has(heading.id));
  assert.equal(paragraphsFromLines([heading], 580, result)[0]?.role, 'section-heading');
  const actualFigure = new Map([[heading.id, { role: 'image', score: .95 }]]);
  assert.equal(protectedText([heading], 580, 760, 2, { regions: [vector], images: [vector], rules: [] }, region, actualFigure)
    .get(heading.id), 'figure artwork');
});
