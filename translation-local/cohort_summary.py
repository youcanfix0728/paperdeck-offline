"""Read explicit mean/SD observations and sex-stratified summaries without inferring statistics."""
from dataclasses import dataclass
from functools import lru_cache
import re

NUMBER=r'(?:[+-]?(?:\d+(?:\.\d+)?|\.\d+))'
UNIT=r'(?:years?(?:\s+old)?|yr[s]?|cm|mm|kg|lb[s]?|m|kg/m[²2])'
LABEL=r'(?:(?i:(?:body\s+)?(?:weight|height)|age|body\s+mass\s+index)|[A-Z][A-Z0-9]{1,5})'
FIELD=re.compile(rf'\b(?P<stat>(?i:mean|average|median))\s+(?P<label>{LABEL})\s*(?:(?i:of)\s+|[:=]\s*)?(?P<v>{NUMBER})\s*(?P<u>(?i:{UNIT})(?![\w/²]))?\s*(?:\(\s*(?:(?i:standard\s+deviation)\s*\(\s*SD\s*\)|SD)\s*=?\s*(?P<d>{NUMBER})\s*(?P<du>(?i:{UNIT})(?![\w/²]))?\s*\)|,\s*SD\s*=?\s*(?P<d2>{NUMBER})\s*(?P<du2>(?i:{UNIT})(?![\w/²]))?)')
DELIM=re.compile(r'\s*(?:,\s*(?:and\s+)?|;\s*(?:and\s+)?|and\s+)\s*(?:an?\s+)?',re.I)
GROUP=re.compile(r'(\d+)\s+(?:were|are)\s+(men|women|males|females)\s*,?\s*(?:with\s+)?(?:an?\s+)?',re.I)
NAMES={'height':'신장','weight':'체중','age':'연령','body height':'신장','body weight':'체중','body mass index':'체질량지수','bmi':'체질량지수'}

@dataclass(frozen=True)
class StatList:
    start:int
    stop:int
    display:str

def _unit(u,age,sd=False):
    if not u:return ''
    if u.lower().startswith(('yr','year')):return ('년' if sd else '세') if age else '년'
    return ' '+u

def _field(m):
    name=m['label'];age=name.lower()=='age'
    return (('중앙값' if m['stat'].lower()=='median' else '평균')+' '+NAMES.get(name.lower(),name)+' '+
            m['v']+_unit(m['u'],age)+' (SD = '+(m['d'] or m['d2'])+_unit(m['du'] or m['du2'],age,True)+')')

@lru_cache(maxsize=2048)
def lists(s):
    fields=list(FIELD.finditer(s));runs=[]
    for m in fields:
        if runs and DELIM.fullmatch(s[runs[-1][-1].end():m.start()]):runs[-1].append(m)
        else:runs.append([m])
    return tuple(StatList(g[0].start(),g[-1].end(),', '.join(map(_field,g))) for g in runs if len(g)>=2)

def complete_groups(s):
    runs=lists(s)
    if not runs:return None
    lead=re.match(r'(?i)(?:of|among)\s+(?:the\s+)?(\d+)\s+(participants|patients|volunteers|subjects)\s*,\s*',s)
    if not lead:return None
    pos=lead.end();groups=[]
    for r in runs:
        if groups:
            sep=DELIM.match(s,pos)
            if not sep:return None
            pos=sep.end()
        g=GROUP.fullmatch(s[pos:r.start])
        if not g:return None
        sex='여성' if g[2].lower() in ('women','females') else '남성'
        groups.append((int(g[1]),sex,g[1]+'명',r.display));pos=r.stop
    if s[pos:].strip() not in ('','.') or len(groups)<2:return None
    if len({g[1] for g in groups})!=len(groups) or sum(g[0] for g in groups)>int(lead[1]):return None
    name={'participants':'참가자','patients':'환자','volunteers':'지원자','subjects':'대상자'}[lead[2].lower()]
    return name+' '+lead[1]+'명 중 '+'. '.join(g[1]+' '+g[2]+'의 측정 결과는 '+g[3]+'였다' for g in groups)+'.'
