import test from 'node:test';
import assert from 'node:assert/strict';
import { extractLines, attachProseIndices } from '../public/pdf-layout.js';
import { inlinePieceTokens, joinPdfTokens } from '../public/pdf-inline.js';
const piece = (text,x,y,width,height=12) => ({text,x,y,width,height,ascent:.92,descent:.26});
test('two group subscripts in a prose row stay distinct; detector must not swallow lone index',()=>{
  const pts=[piece('The ratio (ABC',10,40,78),piece('HI',88,44,8,7),
    piece(') and (ABC',96,40,63),piece('LO',159,44,8,7),piece(') was recorded.',167,40,100)];
  const items=pts.map(({text,x,y,width,height:h})=>({str:text,width,transform:[h,0,0,h,x,y]}));
  const formulas=new Map();
  const lines=extractLines(items,4,{width:300,height:200,scale:1},(_,t)=>t,{},[
    {role:'text',score:1,box:[0,.1,1,.5]},{role:'inline_formula',score:1,box:[.29,.17,.321,.24]}],formulas,true);
  assert.ok(lines[0].text.includes('ABC_{HI}') && lines[0].text.includes('ABC_{LO}'));
  assert.equal(formulas.size,0);
});
test('fraction and last index stay local to their bases',()=>{
  const pts=[piece('t',40,50,5),piece('1/3',45,54,10,7),piece('was observed.',58,50,74),
    piece('The time T',10,80,56),piece('last',66,84,12,7),piece('was long.',82,80,70)];
  assert.deepEqual(attachProseIndices(pts).map(p=>p.text),['t_{1/3}','was observed.','The time T_{last}','was long.']);
});
test('separate column, ambiguous parent, raised citation, and standalone plot text remain untouched',()=>{
  for(const pts of [
    [piece('The peak C',5,50,62),piece('max',91,54,8,7),piece('was observed',101,50,60)],
    [piece('The peak C',5,50,62),piece('The peak D',5,50,62),piece('max',67,54,8,7),piece('was observed',78,50,62)],
    [piece('The peak C',5,50,62),piece('XX',67,46,8,7),piece('was observed',78,50,62)],
    [piece('X',5,50,6),piece('HI',11,54,8,7),piece('Y',20,50,6)]
  ]) assert.equal(attachProseIndices(pts).length,pts.length);
});
test('compact equality is a single original tile with or without a detector hit',()=>{
  const items=[piece('We measured at',10,40,86),piece('s',98,40,5),piece('=',106,40,8),
    piece('sk',116,40,8),piece(', respectively.',125,40,78)]
    .map(({text,x,y,width,height:h})=>({str:text,width,transform:[h,0,0,h,x,y]}));
  for(const score of [.25,.96]){
    const formulas=new Map();
    const lines=extractLines(items,4,{width:300,height:200,scale:1},(_,t)=>t,{},[
      {role:'text',score:1,box:[0,.1,1,.5]},{role:'inline_formula',score,box:[.327,.15,.414,.22]}],formulas,true);
    assert.equal(formulas.size,1);
    assert.equal(formulas.get('PXM0001').alt,'s = sk');
    assert.match(lines[0].text,/at PXM0001, respectively/);
  }
});

test('only abutting digits in a split decimal are joined',()=>{
  const read=x=>joinPdfTokens(inlinePieceTokens([piece('0, 0.',5,50,20),piece('4)',x,50,10)],50,12));
  assert.equal(read(25),'0, 0.4)');
  assert.equal(read(32),'0, 0. 4)');
});
