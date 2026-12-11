"""Bind the operands of scientific expressions and the site/unit of clinical measurements.

Only recognized spans are translated deterministically. All other words still go
through the sentence decoder. The returned positions also support source-grounded
rendering if a model cannot copy an opaque label. No paper IDs, page IDs or data values.
"""
from dataclasses import dataclass
from functools import lru_cache
import re
import cohort_summary

NUM=r'(?:[+−-]?(?:\d+(?:[.,]\d+)*|\.\d+))'
VALUE=rf'{NUM}(?:\s*±\s*{NUM})?'
GREEK=r'[α-ωΑ-Ω](?:_\{[A-Za-z0-9]{1,6}\}|_?[A-Za-z0-9]{1,4}(?![A-Za-z0-9])|\s+[zZ](?![A-Za-z0-9]))?'
SYMB=rf'(?:{GREEK}|[A-Z][A-Za-z0-9]{{0,4}}(?:/[A-Z][A-Za-z0-9]{{0,3}})?|[a-z](?:_\{{[a-z0-9]{{1,5}}\}})?)'
LOG=rf'(?:(?:the\s+)?natural\s+log(?:arithm)?\s+(?:of\s+)?{NUM}|ln\s*\(\s*{NUM}\s*\))'
DIV=re.compile(rf'(?<![\w/])(?P<lhs>{LOG}|{SYMB}|{NUM})\s+(?i:divided\s+by)\s+(?P<rhs>{SYMB}|{NUM})(?![A-Za-z0-9_/])|(?<![\w/])(?P<left>{LOG}|{SYMB}|{NUM})\s*[/⁄÷]\s*(?P<right>{GREEK})(?![A-Za-z0-9_/])')
SINGLE_GREEK=re.compile(rf'(?<![\w-]){GREEK}(?![\w-])')
STAT=re.compile(r'(?<![A-Za-z])(?:I|H|R|r|χ|η|τ)[²³](?![A-Za-z0-9])')
FRACTION=r'(?:\d{1,3}(?:,\d{3})+|\d+)\s*/\s*(?:\d{1,3}(?:,\d{3})+|\d+)'
FRACTIONS=re.compile(rf'(?<![A-Za-z0-9./]){FRACTION}(?:\s+(?:vs\.?|versus)\s+{FRACTION})?(?![\d./])',re.I)
RATE_DEF=re.compile(r',\s*(?:which\s+(?:was|is)\s+(?:defined\s+as\s+)?|where\s+)(?:the\s+)?(?P<est>estimated\s+)?(?P<term>terminal\s+)?(?P<action>elimination|absorption)\s+rate\s+constant\b',re.I)
SITE={'central':'중심','peripheral':'말초','brachial':'상완','aortic':'대동맥','radial':'요골','femoral':'대퇴'}
PHASE={'systolic':'수축기','diastolic':'이완기'}
site='(?:'+'|'.join(SITE)+')';phase='(?:'+'|'.join(PHASE)+')'
BP=re.compile(rf'\b(?P<sites>{site}(?:\s+(?:and|or)\s+{site})?)\s+(?:(?P<phases>{phase}(?:\s+(?:and|or)\s+{phase})?)\s*)?(?P<bp>blood\s+pressures?|BPs?\b|pressures?\b|(?=[(,;]))',re.I)
MASSUNIT=r'(?:kilograms?|kg|pounds?|lbs?|centimet(?:er|re)s?|cm|years?(?:\s+old)?)'
SERIES=re.compile(rf'(?<![A-Za-z0-9.])(?P<vals>{VALUE}(?:\s+(?:versus|vs\.?|and|or|to)\s+{VALUE}){{0,2}})\s*(?P<unit>{MASSUNIT})(?![A-Za-z/²³]|\s*[/⁄])',re.I)
TARGET=re.compile(r'\b(?:(?:body\s+)?weights?|(?:body\s+)?heights?|ages?)\b',re.I)
VESSEL=re.compile(r'\b(?:(left|right|bilateral|contralateral|ipsilateral)\s+)?(?:(common|internal|external)\s+)?(radial|brachial|ulnar|femoral|carotid|tibial)\s+(arter(?:y|ies)|arterial)\b',re.I)
ART={'radial':'요골','brachial':'상완','ulnar':'척골','femoral':'대퇴','carotid':'경','tibial':'경골'}
SIDE={'left':'좌측 ','right':'우측 ','bilateral':'양측 ','contralateral':'반대측 ','ipsilateral':'동측 '}
BARE_PHASE=re.compile(rf'\b({phase})(?:\s+(and|or)\s+({phase}))?\s+(?:blood\s+pressures?|BPs?\b)',re.I)
DOSE_AUC=re.compile(rf'\b(?:the\s+)?(?:(administered|oral|intravenous)\s+)?dose\s*\(\s*({NUM}\s*(?:[mμµn]?g|mcg)(?:/kg)?)\s*\)\s+(?:over|divided\s+by)\s+(?:the\s+)?(AUC(?:[_₀0-9]*[–−-][0-9]+\s*[hH]|[_₀0-9]*[–−-](?:∞|inf)|[₀0-9]*))\b',re.I)
CLINICAL_STATS=re.compile(r'\b(mean|average|median)\s+(?:body\s+)?(weight|height|age)\s*(?:of\s*)?[:=]?\s*('+NUM+')',re.I)
MEAN={'mean':'평균','average':'평균','median':'중앙값'}
OBS={'weight':'체중','height':'신장','age':'연령'}
ID=re.compile(r'(?<![A-Za-z0-9])QVT\s*[-_]?\s*(\d{4})(?![A-Za-z0-9])',re.I)
@dataclass(frozen=True)
class Span:
    start:int
    end:int
    kind:str
    target:str

def _operand(t):
    if re.match(r'(?:the\s+)?natural\s+log|ln\s*\(',t,re.I):return 'ln('+re.search(NUM,t)[0]+')'
    return re.sub(r'\s+','',t)

def blood(m,s):
    sites=m['sites'].lower().split();ph=(m['phases'] or '').lower().split()
    if m['bp'].lower().startswith('pressure') and not ph and sites[0] not in ('brachial','aortic'):return None
    if not m['bp'] and (not ph or not re.search(r'\bblood\s+pres(?:sures?|[-\s]+sures?)\b|\bBPs?\b',s,re.I)):return None
    if not m['bp'] and not re.match(r'\s*\(\s*(?:r\s*=|[pc]\s*[=<>]|CI\b|[+−-]?\d)',s[m.end():],re.I):return None
    sj=' 또는 ' if 'or' in sites else ' 및 ';pj=' 또는 ' if 'or' in ph else ' 및 '
    return sj.join(pj.join(SITE[x]+' '+PHASE[y]+'혈압' for y in ph if y in PHASE) if ph else SITE[x]+' 혈압' for x in sites if x in SITE)

def unit(u):
    u=u.casefold();return '세' if u.startswith('year') else 'kg' if u.startswith(('kg','kilogram')) else 'cm' if u.startswith(('cm','centim')) else 'lb'

@lru_cache(maxsize=4096)
def spans(s):
    raw=[]
    def offer(m,k,t):
        if t:raw.append(Span(m.start(),m.end(),k,t))
    for m in DIV.finditer(s):
        lhs=m['lhs'] or m['left'];rhs=m['rhs'] or m['right']
        # Bare numeric ratios are outside this rule unless there is a log or symbolic operand.
        if not (re.fullmatch(NUM,lhs) and re.fullmatch(NUM,rhs)):
            left=_operand(lhs)
            v=('('+left+')' if '/' in left else left)+'/'+_operand(rhs)
            definition=RATE_DEF.match(s,m.end())
            if definition and re.fullmatch(GREEK,rhs):
                desc=('추정 ' if definition['est'] else '')+('말단 ' if definition['term'] else '')+('소실' if definition['action'].lower()=='elimination' else '흡수')+' 속도상수'
                raw.append(Span(m.start(),definition.end(),'division_definition',v+' ('+_operand(rhs)+' = '+desc+')'))
            else:offer(m,'division',v)
    for m in FRACTIONS.finditer(s):
        offer(m,'fraction',re.sub(r'\s+(?:vs\.?|versus)\s+',' 대 ',re.sub(r'\s*/\s*','/',m[0]),flags=re.I))
    for m in STAT.finditer(s):offer(m,'statistic',m[0])
    for m in SINGLE_GREEK.finditer(s):offer(m,'variable',_operand(m[0]))
    for m in BP.finditer(s):offer(m,'blood_pressure',blood(m,s))
    for m in re.finditer(r'\b(peripheral|central)\s+(brachial|radial|femoral|aortic)\s+(?:(systolic|diastolic)\s+)?(?:blood\s+pressures?|BPs?\b)',s,re.I):
        offer(m,'blood_pressure',SITE[m[1].lower()]+' '+SITE[m[2].lower()]+' '+(PHASE[m[3].lower()] if m[3] else '')+'혈압')
    for m in BARE_PHASE.finditer(s):
        labels=[PHASE[k.lower()]+'혈압' for k in (m[1],m[3]) if k]
        offer(m,'blood_pressure',(' 또는 ' if (m[2] or '').lower()=='or' else ' 및 ').join(labels))
    for m in VESSEL.finditer(s):
        side,branch,vessel,_=[(x or '').lower() for x in m.groups()]
        offer(m,'vessel',SIDE.get(side,'')+{'common':'총','internal':'내','external':'외'}.get(branch,'')+ART[vessel]+'동맥')
    for m in DOSE_AUC.finditer(s):
        offer(m,'dose_division',{'oral':'경구 투여량','intravenous':'정맥 투여량'}.get((m[1] or '').lower(),'투여량')+'('+m[2]+')/'+m[3])
    if re.search(r'\bAUC|\bCL/F\b',s,re.I):
        for m in re.finditer(r'\b(total\s+)?(apparent\s+)?(oral\s+)?clearance\b',s,re.I):
            offer(m,'clearance',('총 ' if m[1] else '')+('겉보기 ' if m[2] else '')+('경구 ' if m[3] else '')+'청소율')
    if re.search(r'\b(?:Q[- ]term|inverse[- ]variance|study[- ]specific\s+weights?|meta-analysis)\b',s,re.I):
        for m in re.finditer(r'(?<!body )\bweight\b(?=\s*(?:=|\(\s*weight\b))|\bQ[- ]term\b',s,re.I):
            offer(m,'statistical_weight','가중치' if m[0].lower()=='weight' else 'Q 통계량 항')
    for m in CLINICAL_STATS.finditer(s):
        # Keep the statistic and its noun together. Masking just "weight"
        # leaves "mean <unknown>" ambiguous between an average and a verb.
        end=m.start(3)
        raw.append(Span(m.start(),end,'summary_label',MEAN[m[1].lower()]+' '+OBS[m[2].lower()]))
    raw.extend(Span(r.start,r.stop,'observations',r.display) for r in cohort_summary.lists(s))
    measured=bool(re.search(r'\b(?:body\s+(?:weight|height)|weigh(?:ed|ts?)|heights?|ages?|aged|subjects|participants|adults|volunteers)\b',s,re.I))
    for m in SERIES.finditer(s):
        un=unit(m['unit']);before=s[max(0,m.start()-36):m.start()]
        if not measured or (un=='세' and not re.search(r'\bage[sd]?\b',s,re.I) and 'old' not in m['unit'].lower()):continue
        if re.search(r'(?:for|during|past|follow[- ]up(?: of)?|after|over|last|within)\s*$',before,re.I) and un=='세':continue
        subgroup=bool(re.search(r'\bage\s+(?:of\s+)?[\d.±\s]+years?\s*\([^()]{0,60}$',s[max(0,m.start()-140):m.start()],re.I))
        if un=='세' and re.match(r'\s+of\s+(?:follow[- ]up|observation|treatment)',s[m.end():],re.I):continue
        if un=='세' and not (subgroup or 'old' in m['unit'].lower() or re.search(r'\bage[s]?(?:\s+of|\s+was|\s+were|\s+range(?:d)?(?:\s+from)?)?\s*[(=:]?\s*$',before,re.I) or
            re.search(r'\bage[s]?\b[^.;]{0,110}$',before,re.I) or re.search(r'\baged\s*$',before,re.I)):continue
        val=re.sub(r'\s*(±)\s*',r'\1',m['vals'])
        val=re.sub(r'\s+(versus|vs\.?|and|or|to)\s+',lambda j:{'versus':' 대 ','vs':' 대 ','and':' 및 ','or':' 또는 ','to':'–'}[j[1].lower().rstrip('.')],val,flags=re.I)
        offer(m,'physical_value',val+('' if un=='세' else ' ')+un)
    for m in TARGET.finditer(s):
        word=m[0].lower()
        if word.startswith('body '):offer(m,'physical_label','체중' if 'weight' in word else '신장')
        elif re.match(r'\s*(?:of\s+|was\s+|were\s+)?[(=:]?\s*\d',s[m.end():]) and (match:=SERIES.search(s,m.end())) and match.start()-m.end()<24:
            un=unit(match['unit'])
            if 'weight' in word and un in ('kg','lb'):offer(m,'physical_label','체중')
            elif 'height' in word and un=='cm':offer(m,'physical_label','신장')
            elif word.startswith('age') and un=='세':offer(m,'physical_label','연령')
    found=[]
    for x in sorted(raw,key=lambda t:(t.start,-t.end)):
        if not found or x.start>=found[-1].end:found.append(x)
    return tuple(found)

def eligible(s, matcher=None):
    ss=spans(s)
    if not matcher or not ss:return ss
    blocked=([(a,b) for a,b,rule,_ in matcher.matches(s) if rule.action!='ignore']
             if hasattr(matcher,'matches') else [m.span() for m in matcher.finditer(s)])
    return tuple(x for x in ss if not any(x.start<b and a<x.end for a,b in blocked))

def mask(s, matcher=None):
    ss=eligible(s,matcher)
    if not ss or re.search(r'QVT\s*[-_]?\s*\d',s,re.I):return s,()
    pieces=[];last=0
    for i,x in enumerate(ss):
        pieces.extend((s[last:x.start],f' QVT{8100+i} '));last=x.end
    return re.sub(' +',' ',''.join(pieces)+s[last:]).strip(),ss

def restore(candidate,ss):
    if re.search(r'QVT',ID.sub('',candidate),re.I):return None
    hits=[int(m[1])-8100 for m in ID.finditer(candidate)]
    if hits!=list(range(len(ss))):return None
    return ID.sub(lambda m:ss[int(m[1])-8100].target,candidate)

def verified_projection(source,target):
    """Ignore only exact copied anchors when comparing pre-existing quantity counters."""
    ss=spans(source)
    if not ss:return source,target
    pieces=[];last=0;t=target
    for x in ss:
        # Match the entire expression/quantity, never an inner digit in a different value.
        m=re.search(r'(?<![A-Za-z0-9.])'+re.escape(x.target)+r'(?![A-Za-z0-9])',t)
        if not m:continue
        pieces.extend((source[last:x.start],' '));last=x.end;t=t[:m.start()]+' '+t[m.end():]
    return ''.join(pieces)+source[last:],t

def physical_mismatch(source,target):
    """A shared-unit comparison binds each observation, not just the final numeral."""
    expected={}
    for x in spans(source):
        if x.kind!='physical_value':continue
        un=re.search(r'(세|kg|cm|lb)$',x.target)[1]
        for v in re.findall(NUM,x.target):expected.setdefault(v,set()).add(un)
    for m in re.finditer(rf'(?<![\d.])({NUM})\s*(kg|킬로그램|cm|센티미터|lb|세|살|years?\b)(?![A-Za-z/²³])',target,re.I):
        unit0={'킬로그램':'kg','센티미터':'cm','살':'세','year':'세','years':'세'}.get(m[2].lower(),m[2].lower())
        if m[1] in expected and unit0 not in expected[m[1]]:return True
    return False

def cohort_source(source):
    return len({m[2].lower() for m in CLINICAL_STATS.finditer(source)})>=2

def localize_cohort(source,target,matcher=None):
    """Keep the fluency of an intact decoding; resolve each label via its own value."""
    if not cohort_source(source):return target
    accepted=eligible(source,matcher)
    observations=[x for x in accepted if x.kind=='summary_label']
    labels={'체중':'체중|무게|중량|가중치','신장':'신장|키|높이','연령':'연령|연세|나이|연령대'}
    for m in CLINICAL_STATS.finditer(source):
        if not any(x.start==m.start() for x in observations):continue
        lab=OBS[m[2].lower()]
        patt=r'(?<![가-힣])(?:평균|중앙값|중위)\s*(?:'+labels[lab]+r')(?P<part>은|는|이|가|의|이었던|인|은 약|는 약)?\s*(?='+re.escape(m[3])+r'(?![\d.]))'
        def repl(hit):
            part=hit['part'] or ''
            if part in ('는','은'):part='은'
            if part in ('가','이'):part='이'
            return MEAN[m[1].lower()]+' '+lab+part+' '
        if len(list(re.finditer(patt,target)))==1:target=re.sub(patt,repl,target,count=1)
    # A year unit following the exact age value may be written as a duration.
    # Never bind a repeated value when it also denotes mass or height.
    exp={}
    for x in accepted:
        if x.kind=='physical_value':
            un=re.search(r'(세|kg|cm|lb)$',x.target)[1]
            for n in re.findall(NUM,x.target):exp.setdefault(n,set()).add(un)
    for n,uns in exp.items():
        if uns=={'세'}:target=re.sub(r'(?<![\d.])('+re.escape(n)+r')\s*년(?=\s*[,)]|\s*(?:및|남성|여성))',r'\1세',target)
    return target

def association_frame(s, exact_term=None):
    # All text must be accounted for: two exposures, their respective signed
    # relationships, labelled correlation intervals, and optional covariates.
    m=re.fullmatch(r'(.+?)\s+and\s+(.+?)\s+(?:were|are)\s+(positively|negatively|inversely)\s+and\s+(positively|negatively|inversely)\s+(associated|correlated),?\s+respectively,?\s+with\s+(.+?)\.?',s,re.I)
    if not m:return None
    sequence,*adj=re.split(r',\s*(?:after (?:adjustment|adjusting) for|adjusted for)\s+',m[6],maxsplit=1,flags=re.I)
    sites=[x for x in spans(s) if x.kind=='blood_pressure']
    cursor=0;fields=[];base=s.index(m[6])
    for x in sites:
        loc=x.start-base
        if loc<0 or loc>=len(sequence) or not re.fullmatch(r'[\s,]*(?:(?:and|or)\s*)?',sequence[cursor:loc],re.I):return None
        stat=re.match(r'\s*\(\s*r\s*=\s*[-+.\d]+\s*(?:[;,]\s*[pP]\s*[<>=≤≥]+\s*[.\d]+\s*)?\)',sequence[x.end-base:],re.I)
        if not stat:return None
        name=(exact_term(s[x.start:x.end]) if exact_term else None) or x.target
        fields.append(name+' '+stat[0].strip());cursor=x.end-base+stat.end()
    if len(fields)<2 or not re.fullmatch(r'\s*(?:blood\s+pressures?)?\s*',sequence[cursor:],re.I):return None
    cov=re.split(r'\s*,\s*(?:and\s+)?|\s+and\s+',adj[0].strip()) if adj else []
    return ([m[1],m[2]],['양의' if t.lower()=='positively' else '음의' for t in [m[3],m[4]]],fields,cov,'상관관계' if m[5].lower()=='correlated' else '연관성')

def clinical_noun(s):
    words={'sex':'성별','age':'연령','trunk fat':'몸통 지방','accelerometer wear time':'가속도계 착용 시간',
           'body mass index':'체질량지수','height':'신장','weight':'체중','smoking':'흡연','nonsmokers':'비흡연자','exercise':'운동','sleep':'수면'}
    s=s.lower().strip()
    if s in words:return words[s]
    m=re.fullmatch(r'(sedentary|light|moderate|vigorous|moderate-to-vigorous)\s+(?:physical\s+)?activit(?:y|ies)',s)
    if m:return {'sedentary':'좌식 활동','light':'저강도 신체 활동','moderate':'중강도 신체 활동','vigorous':'고강도 신체 활동','moderate-to-vigorous':'중·고강도 신체 활동'}[m[1]]
    m=re.fullmatch(r'number of (antihypertensive|antidiabetic|anticoagulant|antiplatelet|lipid-lowering) (?:drugs|medications|agents)',s)
    if m:return {'antihypertensive':'항고혈압제','antidiabetic':'혈당강하제','anticoagulant':'항응고제','antiplatelet':'항혈소판제','lipid-lowering':'지질강하제'}[m[1]]+' 수'
    return None

def frame_translation(s, exact_term=None):
    f=association_frame(s,exact_term)
    if not f:return None
    subjects,signs,fields,cov,kind=f
    def render_noun(noun):
        return (exact_term(noun) if exact_term else None) or clinical_noun(noun)
    subs=list(map(render_noun,subjects));adjust=list(map(render_noun,cov))
    if not all(subs+adjust):return None
    obj='를' if kind=='상관관계' else '을'
    return ('다음 혈압 지표에서 '+subs[0]+'의 경우 '+signs[0]+' '+kind+obj+', '+subs[1]+'의 경우 '+signs[1]+' '+kind+obj+' 보였다. '+
            ', '.join(fields)+'.'+(' 분석에서 다음 변수를 보정했다. '+', '.join(adjust)+'.' if adjust else ''))

def broken_notation(source,target,matcher=None):
    # Positive evidence of a lost symbol/denominator. Allow normal Korean
    # verbal divisions, spacing, and both caret and superscript typography.
    t=re.sub(r'\s+','',target).replace('람다','λ').replace('lambda','λ').replace('⁄','/').replace('÷','/')
    for x in eligible(source,matcher):
        if x.kind.startswith('division'):
            expr=x.target.split(' (',1)[0];lhs,rhs=expr.rsplit('/',1)
            if not re.fullmatch(GREEK,rhs):continue
            if expr in t or (lhs.strip('()')+'/'+rhs in t):continue
            if rhs not in t or rhs+'/'+lhs in t:return True
            if not re.search('나눈|나누|나눠|나뉘|나눈값|분모|분의|제산|비율',t):return True
        elif x.kind=='statistic':
            b,n=x.target
            if not re.search(re.escape(b)+r'(?:\^?\{?'+('2' if n=='²' else '3')+r'\}?|'+n+'|'+('제곱' if n=='²' else '세제곱')+')',t):return True
    return False
