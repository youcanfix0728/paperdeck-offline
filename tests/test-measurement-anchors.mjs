import test from 'node:test';
import assert from 'node:assert/strict';
import { extractLines } from '../public/pdf-layout.js';

const run = (str,x,y,width,size=12) => ({str,width,transform:[size,0,0,size,x,y]});
const read = (items,inline=true) => extractLines(items,7,{width:400,height:200,scale:1},(_,m)=>m,{},[],new Map(),inline);
test('a statistic in a numeric row owns its raised glyph but keeps the glyph box',()=>{
  for(const inline of [true,false]) for(const [base,number,sup] of [['I','2','²'],['R','2','²'],['τ','3','³']]){
    const lines=read([run(base,40,80,6),run(number,46,76,4,8),run('= 17%',51,80,31)],inline);
    const owner=lines.find(l=>l.text.includes(base+sup));
    assert.ok(owner,JSON.stringify(lines.map(l=>l.text)));
    const glyph=owner.pieces.find(p=>p.script===sup);assert.equal(glyph.y,76);assert.equal(glyph.rowY,80);
    assert.equal(lines.flatMap(l=>l.pieces.filter(p=>p.text===number)).length,1);
  }
});
test('a group footnote, a normal-sized digit, and a digit in another column are not exponents',()=>{
  for(const items of [
    [run('group I',10,80,35),run('2',45,76,4,8),run(', then',50,80,31)],
    [run('I',40,80,6),run('2',46,80,6),run('= 17%',53,80,31)],
    [run('I',40,80,6),run('2',245,76,4,8),run('= 17%',251,80,31)],
  ])assert.ok(read(items).every(l=>!l.text.includes('I²')));
});
