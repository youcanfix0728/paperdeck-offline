import assert from 'node:assert/strict';
import test from 'node:test';
import { extractLines } from '../public/pdf-layout.js';
import { protectPublicationSidebar } from '../public/pdf-protection.js';
import { keepWrappedHyphen } from '../public/pdf-inline.js';
import { rankPaperTerms, parseGlossaryRules } from '../public/paper-terms.js';
import { localTranslationTimeoutMs } from '../local-translation-worker.mjs';

test('local MT gives dense pages and glossary retries a bounded time budget',()=>{
  const blocks=(n,size)=>Array.from({length:n},()=>({text:'a'.repeat(size)}));
  assert.equal(localTranslationTimeoutMs(blocks(1,100),true),30000);
  assert.ok(localTranslationTimeoutMs(blocks(18,350))>30000);
  assert.ok(localTranslationTimeoutMs(blocks(18,350),true)>localTranslationTimeoutMs(blocks(18,350)));
  assert.equal(localTranslationTimeoutMs(blocks(150,100),true),180000);
});

const viewport={width:700,height:900,scale:1,transform:[1,0,0,1,0,0]};
const item=(str,x,y,w,h=11)=>({str,width:w,transform:[h,0,0,h,x,y],fontName:'body'});
const lines=(items,regions=[])=>extractLines(items,1,viewport,(_v,t)=>t,{},regions);
test('lexical compound hyphens survive a wrap while syllable splits do not',()=>{
  assert.equal(keepWrappedHyphen('the tissue-to','plasma ratio'),true);
  assert.equal(keepWrappedHyphen('moderate-to','vigorous intensity'),true);
  assert.equal(keepWrappedHyphen('the genotype','related change'),true);
  assert.equal(keepWrappedHyphen('independ','ent evaluations'),false);
});
test('a ligature is joined only at touching prose boundaries on one baseline',()=>{
  const source=[item('The magni',40,100,52),item('ﬁ',92.15,100,6),item('cation increased.',98.18,100,91)];
  assert.equal(lines(source)[0].text,'The magnification increased.');
  assert.equal(lines([item('a second',30,120,50),item('fi',83,120,6),item('eld was measured.',89.02,120,105)])[0].text,'a second field was measured.');
  assert.equal(lines([item('control ',30,120,50),item('fl',80.05,120,6),item('ow',86.05,120,15)])[0].text,'control flow');
});
test('separate text boxes define a gutter at a noncentral position on either side',()=>{
  for(const start of [200,445]){
    const items=[item('A separate body or note',40,200,start-50),item('An adjacent paragraph starts here',start,202,190)];
    const boxes=[[.055,.20,(start-8)/700,.28],[start/700,.20,(start+195)/700,.28]].map(box=>({role:'text',score:.98,box}));
    assert.deepEqual(lines(items,boxes).map(l=>l.text),['A separate body or note','An adjacent paragraph starts here']);
    const joined=lines(items,[{role:'text',score:.98,box:[.05,.20,.95,.28]}]);
    assert.equal(joined.length,1);
  }
});
test('parallel repeated prose can identify the same gutter without a regional model',()=>{
  const items=Array.from({length:8},(_,i)=>[item('Several words on the left',30,200+i*13,156),
    item('The main column at another size',198,202+i*13,340,12)]).flat();
  assert.equal(lines(items).length,16);
  assert.ok(lines(items).every(l=>!l.text.includes('left The main')));
});
const row=(id,text,x,y,width,height=11)=>({id,text,x,y,width,height,top:y-height,bottom:y+2});
test('a narrow publication sidebar is preserved, body funding language and an ordinary second column are not',()=>{
  for(const right of [false,true]){
    const x=right?500:32,body=right?40:252;
    const notes=[row('c','Citation: A. et al.',x,300,137),row('c2','Another line of metadata',x,314,145),
      row('e','Editor: B.',x,334,106),row('f','Funding: Study grant',x,353,143),row('f2','from the university.',x,367,118)];
    const main=Array.from({length:6},(_,i)=>row('b'+i,i===2?'Funding: This is part of the full-width article.':'Main article text remains independent',body,300+i*15,365,13));
    const protectedLines=new Map();
    protectPublicationSidebar([...notes,...main].sort((a,b)=>a.y-b.y),protectedLines,700,900);
    assert.deepEqual([...protectedLines.keys()].sort(),notes.map(r=>r.id).sort());
    const other=new Map();protectPublicationSidebar(main,other,700,900);assert.equal(other.size,0);
  }
});
test('technical noun phrases survive selection even when repeated predicates occur nearby',()=>{
  const para='The renal transit index (RTI) remained stable. The renal transit index remained stable. '+
    'The estimated transit coefficient increased significantly. The estimated transit coefficient increased significantly. '+
    'The time spent in recovery was recorded. The time spent in recovery was recorded.';
  const terms=rankPaperTerms('Renal transit index and estimated transit coefficient',[para]).map(t=>t.toLowerCase());
  assert.ok(terms.includes('renal transit index') && terms.some(t=>t.includes('transit coefficient')));
  assert.ok(terms.every(t=>!/(remained|significantly|time spent)/u.test(t)));
  // An explicit user instruction may intentionally protect a predicate.
  assert.equal(parseGlossaryRules('keep | remained stable')[0].source,'remained stable');
});
