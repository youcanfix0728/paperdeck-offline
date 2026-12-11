"""Translate one layout page locally using Helsinki-NLP OPUS-MT (CC BY 4.0)."""

from collections import Counter
from functools import lru_cache
import json
import os
from pathlib import Path
from time import perf_counter
import re
import sys

import ctranslate2
import sentencepiece
import measurement_anchors
from scientific_literals import (
    CHEMICAL_LABEL, GLYCAN_LITERAL, MASS_AREA_PRODUCT, PK_SYMBOL, RAISED_LABEL, SCIENTIFIC_RELATION,
    MULTIPART_RATIO, STRAIN_MARKER, THRESHOLD, THRESHOLD_UNIT, WEB_URL, compile_terms, protect_literals, restore_literals, restore_markers,
)

from terminology import MAX_RETRY_TERMS, Terminology


PROFILE_FILE = Path(os.environ.get('PAPERDECK_MODEL_CONFIG') or Path(__file__).with_name('model-profiles.json')).resolve()
PROFILE_CONFIG = json.loads(PROFILE_FILE.read_text(encoding='utf-8-sig'))
PROFILE = PROFILE_CONFIG['pairs'][os.environ.get('PAPERDECK_TRANSLATION_PAIR') or PROFILE_CONFIG['activePair']]
MODEL = PROFILE_FILE.parent / PROFILE['directory']
KOREAN = PROFILE['validation'] == 'korean'
SENTENCE_END = re.compile(
    r'(?P<ending>[.!?](?:\[\d+(?:\s*[,–−-]\s*\d+)*\])*'
    r'(?:[⁰¹²³⁴⁵⁶⁷⁸⁹]+|\s+\d{1,3}(?:,\d{1,3})+)?)'
    r'\s+(?=(?:\[\d+[a-z]?(?:\s*[,;–-]\s*\d+[a-z]?)*\]\s*)*(?:[A-ZÀ-ÖØ-Þ]|[a-z]{1,3}[A-Z]{2,}|\d{1,3}[A-Z]{2,}\b|\d[\d,.]*\s+[a-zA-Z]{2,}))'
)
ABBREVIATION = re.compile(r'\b(?:[A-Z]|al|e\.g|i\.e|Fig|Eq|Dr|Ref|No|Inc|Jr|et al|vs)\.$')
DEFINITION_BOUNDARY = re.compile(
    r'(?<=;)\s+(?=(?:and\s+)?(?:PXM\d{4}|[A-Za-z]\w{0,6}_\{[^{}]+\}|[α-ω])'
    r'\s+(?:is|denotes|represents)\b)', re.I)
GREEK_DEFINITION = re.compile(r'^(?:and\s+)?([α-ω])\s+(?:is|denotes|represents)\b', re.I)
FLOW_FRACTION = re.compile(r'^It is (\d+(?:\.\d+)?\s*%) of the (plasma flow|blood flow|lymphatic flow)(\s*\[[\d, –-]+\])?([.;]?)$', re.I)
CAROTENE_SOURCE = re.compile(r'([αβ])\s*[-‐‑–]\s*carotene\b', re.I)
CAROTENE_TARGET = re.compile(r'(?<![A-Za-z])(?:([αβ]|알파|베타|alpha|beta)\s*(?:[-‐‑–]\s*)?)?(?P<name>carotene\b|카로[틴텐])', re.I)
GLYCAN_SOURCE = re.compile(GLYCAN_LITERAL, re.I)
GLYCAN_TARGET = re.compile(r'([αβ]|알파|베타|alpha|beta)\s*(?:[-‐‑–]\s*)?'
                           r'((?:glucomannan|glucan)(?![A-Za-z])|글루코만난|글루칸)', re.I)
GLYCAN_NAMES = {'글루코만난': 'glucomannan', '글루칸': 'glucan'}
GREEK_NAMES = {'알파': 'α', 'alpha': 'α', '베타': 'β', 'beta': 'β'}
CLAUSE_END = re.compile(r'(?<=[;,])\s+(?=[A-Za-z])')
NUMBERS = re.compile(r'(?<![A-Za-z\d])\d+(?:[.,]\d+)*(?![A-Za-z\d])')
SIGNED_NEGATIVE = re.compile(r'(?<![A-Za-z0-9.^₀-₉])(?<!\d\s)[−-]\s*(\d+(?:\.\d+)?)')
MICRO_UNIT = r'[μµ]\s*(?:mol|[gLlMm])'
UNITS = re.compile(rf'(?<![A-Za-z])(?:{MICRO_UNIT}|°\s*[CF]|pmol|fmol|nmol|mg|mL)(?![A-Za-z])')
UNIT_TOKEN = rf'(?:{MICRO_UNIT}|[mnpf]?(?:[gLl]|mol)|kg|minutes?|seconds?|hours?|[cm]?m(?:[²³]|\^[23])?|h|min|s|cells?|시간|분(?![획석산류율자법절리비할])|초(?![과록기반]))'
UNIT_GROUP = rf'(?:{MASS_AREA_PRODUCT}|{UNIT_TOKEN}(?:\s*/\s*{UNIT_TOKEN}){{0,3}}|°\s*[CF]|%)'
QUANTITY_NUMBER = r'[+−-]?\d+(?:[.,]\d+)*'
QUANTITY = re.compile(
    rf'(?<![A-Za-z\d.])({QUANTITY_NUMBER})\s*({UNIT_GROUP})(?![A-Za-z])'
)
CONJOINED_QUANTITIES = re.compile(
    rf'(?<![A-Za-z\d.])({QUANTITY_NUMBER}(?:\s*(?:,\s+(?:(?:and|or)\s+)?|·|\band\b|\bor\b|'
    rf'\bto\b|및|와|과|에서|부터|[~–—-])\s*{QUANTITY_NUMBER})+)\s*'
    rf'({UNIT_GROUP})(?![A-Za-z])', re.I
)
IDENTIFIER = re.compile(r'(?<![A-Za-z0-9])[A-Z]{1,8}[-‐‑–]\d+(?:[A-Za-z][A-Za-z0-9]*)?(?![A-Za-z0-9])')
FORMULA_LITERAL = re.compile(r'(?<![A-Za-z0-9σ])[A-Za-zσ][A-Za-z0-9]{0,5}(?:_\{[A-Za-z0-9_,⋅·/-]+\}|∗)|(?<![A-Za-z0-9])[xyz][¹²³⁴⁵⁶⁷⁸⁹](?!\w)', re.I)
INVERSE_TIME = re.compile(r'(?<![A-Za-z])(?P<unit>min|h|s)\s*(?:\^\s*[−-]\s*1|⁻¹)(?![A-Za-z0-9])')
SCIENTIFIC = re.compile(r'(\d+(?:\.\d+)?)\s*[×x]\s*10\s*(?:\^\s*([+−-]?\d+)|([⁺⁻⁰¹²³⁴⁵⁶⁷⁸⁹]+))')
COUNT_WORDS = dict(zip('one two three four five six seven eight nine ten eleven twelve'.split(), range(1, 13)))
WRITTEN_CLOCK_TIME = re.compile(
    rf'\b({"|".join(COUNT_WORDS)})\s+(seconds?|minutes?|hours?)\b', re.I,
)
CLOCK_UNITS = {'second': 's', 'minute': 'min', 'hour': 'h'}
WRITTEN_CALENDAR_DURATION = re.compile(
    rf'\b({"|".join(COUNT_WORDS)})[-‐‑]\s*(days?|weeks?|months?|years?)\b', re.I,
)
STUDY_FRAME = re.compile(
    r'\b(?:randomi[sz]\w*|trial|participants?|patients?|placebo|treatment|intervention|'
    r'allocated|parallel[- ]group|prespecified|(?:primary|secondary)\s+outcomes?|'
    r'baseline scores?|wait[- ]?list control|(?:compared|comparison)\s+(?:with|to)\s+control)\b', re.I,
)
STUDY_ARM = re.compile(r'\b(?P<noun>arms?)\b', re.I)
ARM_ANATOMY_AFTER = re.compile(r'^\s*(?:[-–]\s*)?(?:pain|injur\w*|movement|strength|position|'
                               r'raise|circumference|swing|rest|assessment|use|function|extension|flexion|'
                               r'(?:is|was)\s+(?:raised|bent|extended|injected|immobilized))\b', re.I)
ARM_ANATOMY_BEFORE = re.compile(
    r'\b(?:(?:left|right|upper|lower|dominant|nondominant|non-dominant|vertical|horizontal|robotic|'
    r'mechanical|affected|unaffected|their|his|her|your|shoulder and)[\s-]*'
    r'|(?:raise[ds]?|lift(?:ed|s)?|bent|lowered|extend(?:ed|s)?|move[ds]?|fractured)\s+(?:an?|the)\s+'
    r'|inject(?:ed|ion)\s+(?:into|in)\s+the\s+)$', re.I,
)
NUMBERED_ARM = re.compile(r'\b(one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})'
                          r'\s*[-‐‑]\s*(?=arms?\b)', re.I)
INTENSITY = re.compile(r'\bmoderate(?:\s*[-–]\s*(?:to\s*[-–]\s*)?|\s+to\s+)vigorous'
                       r'\s+physical activity\b', re.I)
KO_INTENSITY = re.compile(r'중\s*[·ㆍ/\-]\s*고\s*강도|중(?:간|등)(?:도|강도)?[^.]{0,32}'
                          r'(?:고\s*강도|격렬|격한|활발|높은\s*강도)|moderate.+?vigorous', re.I)
OLDER_WITH_FRAILTY = re.compile(r'\bolder adults with frailty\b', re.I)
AVERAGE_ACTIVITY = re.compile(
    r'\baverage\s+(\d+\s+(?:s|min|h)(?:\s+per\s+(?:day|week|month))?)\s+in\s+'
    r'(moderate to vigorous physical activity)\b', re.I,
)


def written_durations(text):
    return WRITTEN_CLOCK_TIME.sub(
        lambda m: f'{COUNT_WORDS[m[1].lower()]} {CLOCK_UNITS[m[2].lower().rstrip("s")]}', text)


# An isolated sentence can lose the trial context supplied by adjacent prose.
# Require evidence beyond "both arms", which is also common in anatomy.
ARM_EXPOSURE = re.compile(
    r'\b(?:pharmacokinetic\w*|exposures?|doses?|dosing|bioavailability|half[- ]life|'
    r'plasma concentrations?|AUC|matrices|trough|[0-9.]+\s*(?:mg|µg|μg|mcg|ng/mL))\b', re.I)


def study_arm_names(text, source):
    if not (STUDY_FRAME.search(source) or ARM_EXPOSURE.search(source)):
        return text

    def group(match):
        if ARM_ANATOMY_BEFORE.search(text[max(0, match.start()-30):match.start()]) or ARM_ANATOMY_AFTER.match(
                text[match.end():]):
            return match[0]
        word = 'groups' if match[0].lower().endswith('s') else 'group'
        return word.capitalize() if match[0][0].isupper() else word

    text = STUDY_ARM.sub(group, text)
    text = re.sub(r'\bwait[- ]?list control\b(?!\s+(?:group|condition)\b)', 'waitlist control group', text, flags=re.I)
    return re.sub(r'\b(compared (?:with|to)) control(?=\s*[,.;)]|$)', r'\1 the control group', text, flags=re.I)


ORDER_MAGNITUDE = re.compile(rf'\b({"|".join(COUNT_WORDS)}|[1-9]\d?)\s+orders?\s+of\s+magnitude\b', re.I)
MAGNITUDE_FACTOR = re.compile(r'(?<![\w.,])(\d{1,3}(?:,\d{3})+|\d+)\s*[-‐‑–]?\s*(?:fold\b|배(?!치))', re.I)
TOKEN_COUNT = re.compile(r'(?<![\w.,])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*([KMB]?)'
                         r'\s*[-‐‑–]?\s*(?:tokens?\b|토큰)', re.I)
COUNT_WORDS.update(both=2, single=1, first=1, second=2, third=3)
REPLICATES = {'triplicate': 3, 'sextuplicate': 6}
REPLICATE_PHRASE = re.compile(r'\bin (triplicate|sextuplicate)\b', re.I)
OUTCOME_ORDER = re.compile(r'\b(primary(?:\s+and\s+secondary)?|secondary)(?=\s+(?:outcomes?|endpoints?)\b)', re.I)
KOREAN_OUTCOME_ORDER = re.compile(r'(?<![가-힣])(일\s*차(?:\s*및\s*이\s*차)?|이\s*차|주요)(?:적(?:인)?)?\s*(?=(?:평가\s*)?(?:결과|종점|변수))')
TRIAL_GROUP_COUNT = re.compile(
    rf'\b({"|".join(COUNT_WORDS)})\s+(?=(?:independent|study|treatment|experimental|control|comparison)\s+groups?\b)', re.I)
KOREAN_TRIAL_COUNT = re.compile(
    r'(?<![가-힣])([한두세네양])\s*(?=(?:독립|연구|치료|실험|대조|비교|중재|투여)?군'
    r'(?:(?:에서|으로|간|에|의|을|이|은|과|도|별|만|모두)(?:도|는|의|만|에서)?)?(?![가-힣]))')
PREVENTION_LEVEL = re.compile(r'\b(primary|secondary|tertiary)(?=\s+(?:disease\s+)?prevention\b)', re.I)
KOREAN_PREVENTION_LEVEL = re.compile(r'(?<![가-힣0-9])([123일이삼])\s*차\s*(?=예방)')
PRIMARY_CARE_LEVEL = re.compile(r'\bprimary(?=\s+(?:health(?:\s+care)?|care)\s+(?:cent(?:er|re)s?|clinics?|facilit(?:y|ies))\b)', re.I)
TENS = dict(zip('twenty thirty forty fifty sixty seventy eighty ninety'.split(), range(20, 100, 10)))
COMPOUND_COUNT = re.compile(
    rf'\b({"|".join(TENS)})(?:[-‐‑ ](one|two|three|four|five|six|seven|eight|nine))?'
    r'(?=(?:\s*\(\s*\d+(?:\.\d+)?\s*%\s*\))?\s+(?:of\s+(?:the\s+)?)?'
    r'(?:(?:pediatric|adult|healthy|male|female)\s+)?(?:participants?|patients?|subjects?|animals?|samples?|groups?)\b)', re.I
)
ROMAN_PHASES = {'I': 1, 'II': 2, 'III': 3, 'IV': 4, 'V': 5}
CLINICAL_PHASE = re.compile(r'\bphase\s+(I{1,3}|IV|V)\b', re.I)
KOREAN_PHASE = re.compile(r'(?<![A-Za-z])(?:제\s*)?(I{1,3}|IV|V)\s*상', re.I)
ROMAN_TRIAL_STAGE = re.compile(r'단계\s*(I{1,3}|IV|V)\s*(임상\s*시험)', re.I)
PHASE_COMBINATION = re.compile(r'\bphase\s+(I{1,3}|IV|V)\s*/\s*(I{1,3}|IV|V)([a-z])?\b', re.I)
ARABIC_ORDINAL = re.compile(r'(?<![A-Za-z\d.])(\d+(?:\.\d+)?)(?:st|nd|rd|th)\b', re.I)
MONTH_NUMBERS = {name: month for month, name in enumerate(
    'January February March April May June July August September October November December'.split(), 1
)}
MONTH_YEAR = re.compile(rf'\b({"|".join(MONTH_NUMBERS)})\s+(?:of\s+)?((?:18|19|20)\d{{2}})\b')
DATE_MONTH = '|'.join(MONTH_NUMBERS)
DATE_YEAR = r'(?:18|19|20)\d{2}'
DAY_MONTH_YEAR = rf'[0-3]?\d\s+(?:{DATE_MONTH})\s+{DATE_YEAR}'
FULL_DATE = re.compile(rf'\b([0-3]?\d)\s+({DATE_MONTH})\s+({DATE_YEAR})\b', re.I)
KOREAN_FULL_DATE = re.compile(r'(?<!\d)((?:18|19|20)\d{2})\s*년\s*([01]?\d)\s*월\s*([0-3]?\d)\s*일')
RECRUITMENT_CLAUSE = re.compile(
    rf'^(?P<cohort>[^.;]+?)\s+who\s+(?P<qualifier>(?:are|were|had|have|underwent|received)\s+[^.;]+?)'
    rf'\s+(?P<verb>were (?:enrolled|recruited|included))\s+between\s+'
    rf'(?P<start>{DAY_MONTH_YEAR})\s+and\s+(?P<end>{DAY_MONTH_YEAR})'
    r'(?P<site>\s+(?:at|in|from)\s+[^.;]+)?\.?$', re.I)
ROMAN_GRADE = str.maketrans({'Ⅰ': 'I', 'Ⅱ': 'II', 'Ⅲ': 'III', 'Ⅳ': 'IV', 'Ⅴ': 'V'})
ASA_RANGE = re.compile(r'\bASA\s*(?:grades?|class(?:es)?|등급|급료|클래스)?\s*'
                       r'(IV|I{1,3}|V|[Ⅰ-Ⅴ])\s*(?:[-~–—]|to|에서|부터|에)\s*(IV|I{1,3}|V|[Ⅰ-Ⅴ])'
                       r'(?![A-Za-zⅠ-Ⅴ])(?:\s+(?:grades?|class(?:es)?)\b|\s*(?:등급|급료))?', re.I)
COUNT_MODIFIERS = (
    r'(?:(?:drug delivery|different|novel|adult|pediatric|allometric|statistical|'
    r'architectural|existing|programming|logical|generative|two[- ]compartment|bolus\s+maintenance\s+dosing(?:\s+\([A-Z]{1,6}\))?|(?-i:[A-Z]{2,}\d+)|PopPK|PBPK)\s+){0,5}'
)
WRITTEN_COUNT = re.compile(
    rf'\b({"|".join(COUNT_WORDS)})(?=\s+(?:{COUNT_MODIFIERS}'
    r'(?:stud(?:y|ies)|metrics?|systems?|doses?|products?|formulations?|models?|modules?|groups?|species|animals?|tissues?|mechanisms?|'
    r'compartments?|regimens?|inhibitors?|years?|days?|weeks?|patients?|participants?|subjects?|nanoplatforms?|excipients?|phases?|'
    r'(?:infusion\s+)?times?|infusions?|periods?|synthetic\s+phospholipids?|methods?|clinical\s+(?:studies|trials?)|'
    r'Swiss\s+hospitals?|planes?|analytes?|captures?|blocks?|simulations?|(?:(?:release|kinetic|model|unknown)\s+)?parameters?|'
    r'(?:main\s+)?components?|elements?|dimensions?|means?|options?|challenges?|techniques?|benefits?|benchmarks?|moments?|gradients?|page\s+types?|curators?|ways?|(?:main\s+)?(?:clearance\s+)?routes?|'
    r'(?:independent\s+)?measurements?|(?:types?|kinds?)\s+of|preclinical\s+prototypes?|parallel\s+elimination\s+processes|'
    r'(?:data\s+)?points?|derivatives?|blood\s+compartments?|steps?|visits?|(?:[A-Za-z]+-)*functions?|'
    r'(?-i:[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)*s)|'
    r'of\s+the\s+(?:parameters|groups|formulations|products|animals|samples))|'
    r'phase\s+\d+\s+clinical\s+trials?)\b|[-\s]?(?:fold|compartment|line|step|order|parametric|point|dimensional)\b)', re.I
)
WRITTEN_KOREAN_COUNT = re.compile(r'(?<![가-힣])([한두세네])(?=\s*(?:회|배(?!치)|번(?!\s*째)|제품|제형|모델|그룹|동물|조직|개(?!입|선|발|체|요)|가지(?!고)|명|년|개월|주|일|기전|구획|건|방법|요법|요소|평균|임상\s*시험|단계|매개\s*변수|모수|블록|점(?=(?:의|을|에서|으로)?(?:\W|$))))')
COORDINATED_COUNT = re.compile(
    rf'\b({"|".join(COUNT_WORDS)})\s+(?=(?:and|or)\s+(?:{"|".join(COUNT_WORDS)})\s+(?:visits?|steps?|doses?|groups?)\b)', re.I)
RESEARCH_COUNT = re.compile(
    rf'\b({"|".join(COUNT_WORDS)})\s+(?=(?:(?!(?:a|an|the|and|or|can|could|may|might|must|will|would|should|is|are|was|were|has|have)\b)'
    r'[A-Za-z]+(?:-[A-Za-z]+)*\s+){0,3}(?:structures?|variants?|isolates?|strains?|transformants?|'
    r'targets?|promoters?|cassettes?|backbones?|strategies|approach(?:es)?|decades?)\b(?![-‐‑]))', re.I)
RESEARCH_KOREAN_COUNT = re.compile(r'(?<![가-힣])([한두세네])\s+(?=(?:[가-힣]+\s+){0,2}'
                                  r'(?:전략|접근법|균주|카세트|변이체|분리주|프로모터))')
KOREAN_LAYOUT_COUNT = re.compile(r'(?<![가-힣])(?:(한|두|세|네)\s*차원|(한|두|세|네|단일)\s*(?:줄|행)(?:짜리)?\s*제목)')
CITATION_PAGE = re.compile(r'(?<![A-Za-z0-9])([1-9]\d{0,3})\s*([a-e])(?=\s*[)\]])')
FIGURE_PANEL = re.compile(r'(?<![A-Za-z])(?:fig(?:ures?)?\.?|tables?|그림|표)\s*(?:S)?(\d+)\s*([a-z])(?![A-Za-z0-9])', re.I)
REFERENCE_LABEL = re.compile(r'(?<![A-Za-z])(?:fig(?:ures?)?\.?|tables?|그림|표)\s*S?\d+[A-Z]?(?:,\s*[A-Z](?![\w.]))*', re.I)
STRAIN_SUFFIX = re.compile(r'(?<![A-Za-z0-9_])([A-Z][A-Za-z]{1,7}\d{2,})\s*([Δ↓])(?![A-Za-z])')
PREDICTIVE_TITLE = re.compile(r'^(?P<model>.+?\bmodel)\s+of\s+(?P<topic>.+?)\s+to\s+(?P<simultaneous>simultaneously\s+)?predict\s+(?P<end>.+)$', re.I)
MODEL_PURPOSE = re.compile(r'^(?P<model>.+?\bmodel(?:ing|ling)?)\s+to\s+predict\s+(?P<end>.+)$', re.I)
SUPERSCRIPT = str.maketrans('⁺⁻⁰¹²³⁴⁵⁶⁷⁸⁹', '+-0123456789')
ROUTES = {
    'iv': re.compile(r'\bintravenous(?:ly)?\b|정맥', re.I),
    'id': re.compile(r'\bintraduodenal(?:ly)?\b|십이지장', re.I),
    'oral': re.compile(r'\borally\b|\boral\s+(?:dose|dosing|administration)\b|경구', re.I),
}
DOSE_CLAUSE = re.compile(r'\s+\b(?:or|whereas|while|and)\b\s+|[;.]\s+|(?:하거나|하였고|했고|반면|또는)')
IN_VIVO = re.compile(r'\bin[\s-]+vivo\b', re.I)
IN_VITRO = re.compile(r'\bin[\s-]+vitro\b', re.I)
UNREADABLE_SOURCE = re.compile(r'[\x00-\x08\x0b-\x1f\x7f\ufffd]')
INLINE_MATH_ID = re.compile(r'(?<![A-Za-z0-9])PXM\d{4}(?![A-Za-z0-9])')
KOREAN_TIME = re.compile(r'(?<=\d)\s*(시간|분)(?![가-힣])|(?<=\d)\s*(시간|분)(?=(?:이|을|에|의|과|은|만|간)(?:\W|\s|$))')
SECTION_HEADING = re.compile(r'^(?:(\d+(?:\.\d+)*)\.?\s*[|│]?\s+)?(abstract|introduction|background|purpose|(?:materials and )?methods|results(?: and discussion)?|conclusions?|discussion|limitations?|mechanistic study|nomenclature|model equations|statistical analysis)\s*[:.]?$', re.I)
SECTION_NAMES = {'abstract': '초록', 'introduction': '서론', 'background': '배경', 'purpose': '목적',
                 'methods': '방법', 'materials and methods': '재료 및 방법', 'results': '결과', 'conclusion': '결론', 'conclusions': '결론',
                 'discussion': '고찰', 'results and discussion': '결과 및 고찰', 'limitation': '한계', 'limitations': '한계', 'mechanistic study': '기전 연구',
                 'nomenclature': '기호 정의', 'model equations': '모델 방정식', 'statistical analysis': '통계 분석'}
LEADING_LABEL = re.compile(r'^(?i:(abstract|purpose|methods|results|conclusions))(?::\s+|\s+(?=[A-Z]))')
VIVO_KO = re.compile(r'(?:생체|체)\s*내|(?:신체|생체|몸)\s*(?:의\s*)?(?:안|내부)|살아\s*있는\s*(?:유기체|생물)|생물체에서')
VITRO_KO = re.compile(r'(?:생체|체)\s*외|시험관|(?:신체|생체|몸)\s*(?:의\s*)?(?:밖|외부)')
CONTEXT_MARKERS = (
    (IN_VITRO, 'IVT901', '체외'), (IN_VIVO, 'IVV902', '생체 내'),
    (OLDER_WITH_FRAILTY, 'FOT903', '노쇠한 고령자'),
    (INTENSITY, 'MVP904', '중·고강도 신체 활동'),
)
INHIBITOR_CONDITIONS = re.compile(
    r'\bwith and without (?P<name>[A-Za-z][A-Za-z0-9/−-]{1,39}) inhibitors?\b')
INHIBITOR_MARKER = re.compile(r'(?<![A-Za-z0-9])VCT905(?![A-Za-z0-9])', re.I)
MODEL_METABOLITES = re.compile(r'\b(model) of ([A-Z][A-Z0-9-]{1,20}) with its metabolites\b')
IMPLICIT_COMPARISON = re.compile(
    r'\b(?P<first>[A-Z][A-Z0-9-]{1,15}) (?:appeared to have|had|showed) [^,.;]{1,120}?\bthan '
    r'(?P<second>[A-Z][A-Z0-9-]{1,15})\b[^,.;]{0,100},\s+with\s+[^,.;]{1,100}?\bof\s+'
    r'(?P<a>\d+(?:\.\d+)?) (?P<versus>versus|vs\.?) (?P<b>\d+(?:\.\d+)?) for (?P=second)\b')
LIMITED_CONTRIBUTION = re.compile(
    r'\b(?P<copula>was|were) driven mainly by (?P<main>[^,;]{4,160}), with (?:a )?minimal contribution from '
    r'(?P<minor>[^,;]{4,160})(?=[.!?]$)', re.I)
LIST_PREFIX = re.compile(r'^((?:\d{1,2}(?:\.\d{1,2})+[.)]?|\d{1,2}[.)])\s+)(?=[A-Za-z])')
LIST_MARKER = re.compile(r'\d{1,2}(?:\.\d{1,2})*[.)]')
PROSE_ASIDE = re.compile(r'\(([^()]{16,260})\)')
SIGNIFICANCE = re.compile(r'(?<![A-Za-z])p\s*([<>=≤≥])\s*(0\.\d+)(?!\d|\.\d)', re.I)
INLINE_SLOPE = re.compile(r'\(slope\s*=\s*([α-ω])\)', re.I)
MEAN_AND_SD = re.compile(r'\bmean\s*±\s*standard deviation\b', re.I)
GLOSSARY_LABEL = re.compile(r'^(General|Subscripts)\.\s+', re.I)
GLOSSARY_ENTRY = re.compile(r'^([A-Za-z][A-Za-z0-9]{0,4}(?:_\{[A-Za-z0-9]+\})?),\s+(.+)$')
NESTED_EFFECT = re.compile(
    r'^(?P<label>Appendix\s+[IVXLCDM]+:\s*)?Effect of (.+?) on the impact of (?:the )?changes? in (?:the )?(.+?) on (.+)$', re.I
)
GLOSSARY_TERMS = {
    'blood flow rate': '혈류량', 'tissue weight': '조직 중량', 'pravastatin concentration': '프라바스타틴 농도',
    'tissue/blood partition coefficient': '조직/혈액 분배계수', 'blood unbound fraction': '혈액 비결합 분율',
    'tissue unbound fraction': '조직 비결합 분율', 'maximum transport velocity': '최대 수송 속도',
    'half-saturation concentration for transport': '수송의 반포화 농도', 'renal clearance': '신장 청소율',
    'intrinsic hepatic uptake clearance': '고유 간 흡수 청소율', 'intrinsic biliary clearance': '고유 담즙 청소율',
    'passive diffusion clearance on the sinusoidal membrane': '동양혈관막의 수동 확산 청소율',
    'intrinsic metabolic clearance': '고유 대사 청소율', 'fraction absorbed': '흡수 분율',
    'absorption rate constant': '흡수 속도 상수', 'blood': '혈액', 'lung': '폐', 'brain': '뇌', 'muscle': '근육',
    'kidney': '신장', 'gastrointestinal tract': '위장관', 'liver': '간',
    'liver extracellular space': '간 세포외 공간', 'influx': '유입', 'metabolism': '대사',
    'uptake clearance': '흡수 청소율',
}


# "C." in a panel range ends a sentence. An author's initial generally doesn't.
LABEL_END = re.compile(
    r'\b(?:fig(?:ure)?s?|tables?|panels?|groups?|arms?|appendi(?:x|ces)|supplements?|'
    r'parts?|cohorts?|sections?|eq(?:uation)?s?)\.?\s+(?:S?\d+\s*)?[A-Z]'
    r'(?:\s*(?:[-–—−,]|and|to)\s*(?:S?\d+\s*)?[A-Z])*\.$', re.I)
PROSE_RESTART = re.compile(
    r'(?:Although|However|Meanwhile|Moreover|Nevertheless|Consequently|Therefore|'
    r'Furthermore|Additionally|Conversely|In contrast|In addition|These|Those|This|We)\b')


def sentence_break(piece, following):
    if LIST_MARKER.fullmatch(piece):
        return False
    if not ABBREVIATION.search(piece):
        return True
    if LABEL_END.search(piece):
        return True
    # Keep "A. Smith", "Fig. 2", "e.g. Plasma" and list markers intact.
    return bool(re.search(r'(?:\b[A-Z]|\bet al|\bInc|\bJr)\.$', piece)
                and len(piece.split()) >= 4 and PROSE_RESTART.match(following))


def sentences(text):
    start = 0
    parts = []
    for match in SENTENCE_END.finditer(text):
        piece = text[start:match.end('ending')]
        if sentence_break(piece, text[match.end():]):
            parts.append(piece)
            start = match.end()
    return [clause for part in (*parts, text[start:]) for clause in DEFINITION_BOUNDARY.split(part)]


def glossary(text):
    label = GLOSSARY_LABEL.match(text)
    body = text[label.end() if label else 0:]
    entries = [GLOSSARY_ENTRY.fullmatch(entry.strip()) for entry in body.rstrip('.').split(';')]
    if len(entries) < 4 or not all(entries):
        return None
    heading = {'general': '기본 기호', 'subscripts': '아래첨자'}[label[1].lower()] if label else ''
    return heading, [entry[1] for entry in entries], [entry[2] for entry in entries]


MEASUREMENT_ITEM = re.compile(
    rf'(?:[a-z]\.)?\s*{QUANTITY_NUMBER}\s*(?:{UNIT_GROUP})\s*'
    rf'(?:[A-Z]{{1,5}}\s*)?\+\s*{QUANTITY_NUMBER}\s*(?:{UNIT_GROUP})\s*'
    rf'every\s+({QUANTITY_NUMBER})\s+(hours?|h|minutes?|min)\.?$'
)
MEASUREMENT_BOUNDARY = re.compile(r';\s*|\s+(?=[a-z]\.\s+\d)')


def measurement_list(text):
    # Decode the lead-in once and retain every row of a data-only list.
    introduction, separator, body = text.partition(':')
    if not separator:
        return None
    rows = MEASUREMENT_BOUNDARY.split(body.strip())
    matches = [MEASUREMENT_ITEM.fullmatch(row) for row in rows]
    if len(rows) < 2 or not all(matches):
        return None
    units = dict(h='시간', hour='시간', min='분', minute='분')
    result = []
    for row, match in zip(rows, matches, strict=True):
        dose = re.split(r'\s+every\s+', row, maxsplit=1)[0]
        result.append(f'{dose} ({match[1]}{units[match[2].rstrip("s")]} 간격)')
    return introduction.rstrip(), '; '.join(result) + ('.' if body.endswith('.') else '')


TIMING_DURATION = rf'{QUANTITY_NUMBER}\s*(?:seconds?|minutes?|hours?|days?|weeks?|sec|min|s|h|d)'
TIMING_LEAD = re.compile(
    rf'^(?P<head>.+?\b(?:observed|recorded|collected|measured|assessed|monitored))\s+'
    rf'(?=(?:{TIMING_DURATION}\s+)?(?:before|after|during)\b)', re.I)
TIMING_ROW = re.compile(r'\s*(?P<body>.+?)\s*\((?P<label>T\d+)\)(?:\s*[,;]\s*|\s+(?=and\b)|\.?\s*$)')
TIMING_EVENT = re.compile(
    rf'(?:(?P<duration>{TIMING_DURATION})\s+)?(?P<relation>before|after|during)\s+'
    r'(?P<event>[^,;()]+)', re.I)
TIMING_JOIN = re.compile(r',?\s+and\s+(?=(?:before|after|during)\b)', re.I)
TIMING_HEADING = re.compile(r'^([A-Za-z][A-Za-z -]{2,48}):\s+')
TIMING_RELATIONS = {'before': '전', 'after': '후', 'during': '중'}
TIMING_TERMS = {'vital signs': '활력 징후', 'medication': '투약', 'extubation': '발관'}


def fixed_timing_phrase(text):
    if re.fullmatch(r'[A-Z][A-Z0-9-]{1,11}', text):
        return text
    return TIMING_TERMS.get(text.lower())


def timing_list(text):
    lead = TIMING_LEAD.match(text)
    if not lead:
        return None
    position = lead.end()
    rows = {}
    while position < len(text):
        row = TIMING_ROW.match(text, position)
        if not row or row['label'] in rows:
            return None
        body = re.sub(r'^and\s+', '', row['body'], flags=re.I)
        events = [TIMING_EVENT.fullmatch(piece) for piece in TIMING_JOIN.split(body)]
        if any(not m or (m['duration'] and m['relation'].lower() == 'during') for m in events):
            return None
        rows[row['label']] = [((m['duration'] or '').strip(), m['relation'].lower(), m['event'].strip())
                              for m in events]
        position = row.end()
    if len(rows) < 3:
        return None
    heading = TIMING_HEADING.match(lead['head'])
    head = lead['head'][heading.end():] if heading else lead['head']
    return heading[1] if heading else '', head + ' at the following time points.', rows


ROMAN_ENUMERATION = re.compile(r'(?:^|(?<=[;:]))\s*(?:or\s+|and\s+)?(\([ivx]{1,5}\))\s+', re.I)
MEASURED_CLAUSE = re.compile(r',\s+(?=(?:and\s+)?(?:\d+(?:[.,]\d+)*\s*%|average\b))', re.I)


GROUP_SIZE_AT_END = re.compile(r'\s*\(\s*n\s*=\s*(\d+(?:,\d{3})*)\s*\)\s*\.?$', re.I)
RANDOM_ALLOCATION = re.compile(
    r'^(.+?)\s+(?:were|was)\s+(?:allocated|assigned|randomi[sz]ed)\s+'
    r'(?:by|using)\s+(.+\brandomi[sz]\w*(?:\s*\([^()]+\))?)\s+to$', re.I,
)


def roman_entries(text):
    labels = list(ROMAN_ENUMERATION.finditer(text))
    if (len(labels) < 2 or labels[0].start() == 0 or text[labels[0].start()-1] != ':'
            or len({match[1].lower() for match in labels}) != len(labels)):
        return '', []
    intro = text[:labels[0].start()].rstrip(': ').strip()
    entries = [(match[1], text[match.end():labels[i+1].start() if i+1 < len(labels) else len(text)].rstrip('; '))
               for i, match in enumerate(labels)]
    if not intro or any(not body or body.count('(') != body.count(')') for _, body in entries):
        return '', []
    return intro, entries


def labeled_group_sizes(text):
    _, entries = roman_entries(text)
    sizes = [(label.lower(), GROUP_SIZE_AT_END.search(body)) for label, body in entries]
    return [(label, match[1].replace(',', '')) for label, match in sizes] if all(match for _, match in sizes) else []


def retry_clauses(text):
    intro, entries = roman_entries(text)
    if entries:
        header = [intro]
        if (design := RANDOM_ALLOCATION.fullmatch(intro)):
            header = [f'The study included {design[1]}',
                      f'Participants were assigned to the following groups using {design[2]}']
        elif re.search(r'\b(?:allocated|assigned|randomi[sz]ed)\b.+\bto$', intro, re.I):
            header[0] += ' the following groups'
        display = []
        chunks = []
        for label, chunk in entries:
            sample = GROUP_SIZE_AT_END.search(chunk)
            if sample:
                chunk = chunk[:sample.start()].rstrip(' ,')
            display.append(f'{label} {{}}' + (f' (n = {sample[1]})' if sample else ''))
            chunks.append(chunk)
        return [*header, *chunks], '. '.join(['{}'] * len(header)) + ': ' + '; '.join(display)
    measured = MEASURED_CLAUSE.split(text)
    if len(measured) >= 3 and all(chunk.count('(') == chunk.count(')') for chunk in measured):
        return [chunk.removeprefix('and ').strip() for chunk in measured], '. '.join(['{}'] * len(measured))
    for conjunction in re.finditer(r',\s+and\s+(?=\d+(?:\.\d+)?\s*%)', text, re.I):
        left, right = text[:conjunction.start()], text[conjunction.end():]
        if left.count('(') == left.count(')') and right.count('(') == right.count(')') and '%' in left:
            return [left, right], '{}. 또한 {}'
    contrast = re.search(r',\s+(?:whereas|while|but)\s+', text, re.I)
    if contrast:
        left, right = text[:contrast.start()], text[contrast.end():]
        if left.count('(') == left.count(')') and right.count('(') == right.count(')'):
            return [left, right], '{}. 반면 {}'
    # Keep explanatory asides and citations intact unless the aside itself
    # contains enough prose to translate as an independent phrase.
    for match in PROSE_ASIDE.finditer(text):
        before, after = text[:match.start()].strip(), text[match.end():].strip()
        if len(re.findall(r'\b[A-Za-z]{3,}\b', match[1])) >= 5 and before and after:
            return [before, match[1], after.lstrip(',; ')], '{} ({}), {}'
    chunks = CLAUSE_END.split(text)
    return chunks if all(chunk.count('(') == chunk.count(')') for chunk in chunks) else [text], None


def normalize_unit(unit):
    unit = re.sub(r'\s+', '', unit).replace('µ', 'μ')
    unit = unit.replace('•', '·').replace('⋅', '·')
    unit = unit.replace('^2', '²').replace('^3', '³')
    for source, target in ((r'hours?|시간', 'h'), (r'minutes?|분', 'min'), (r'seconds?|초', 's')):
        unit = re.sub(rf'(?:^|(?<=/))(?:{source})(?=/|$)', target, unit)
    return re.sub(r'l(?=/|$)', 'L', unit)


KOREAN_THRESHOLD_UNIT = r'개월|시간|세|년|주|일|분|초'
POSTFIX_BOUND = re.compile(rf'(?P<value>{QUANTITY_NUMBER})\s*(?P<unit>{THRESHOLD_UNIT}|{KOREAN_THRESHOLD_UNIT})?\s*(?P<op>이상|이하|초과|미만)')
BOUND_OP = {'>=': '≥', '<=': '≤', '이상': '≥', '이하': '≤', '초과': '>', '미만': '<'}
BOUND_TIME = {'세': 'year', '년': 'year', '개월': 'month', '주': 'week', '일': 'day'}
BOUND_LABEL = re.compile(r'(?:\(([A-Z][A-Z0-9]{1,9})\)|\b(SBP|DBP)|((?:수축기|이완기)\s*혈압))\s*(?:은|는|이|가)?\s*$')


def threshold_label(prefix):
    label = BOUND_LABEL.search(prefix)
    if not label:
        return ''
    return label[1] or label[2] or ('SBP' if label[3].startswith('수축기') else 'DBP')


def threshold_bindings(text, korean=False, labels=()):
    bounds = Counter()
    matches = list(THRESHOLD.finditer(text))
    if korean:
        matches.extend(m for m in POSTFIX_BOUND.finditer(text)
                       if not any(t.start() <= m.start('value') < t.end() for t in matches))
    for match in matches:
        unit = match['unit'] or ''
        if korean and not unit and match.re is THRESHOLD:
            suffix = re.match(rf'\s*({KOREAN_THRESHOLD_UNIT})', text[match.end():])
            unit = suffix[1] if suffix else ''
        unit = re.sub(r'^(year|month|week|day)s$', r'\1', normalize_unit(BOUND_TIME.get(unit, unit)))
        label = threshold_label(text[:match.start()])
        bounds[label if label in labels else '', BOUND_OP.get(match['op'], match['op']), match['value'].replace('−', '-'), unit] += 1
    return bounds


RATE_MEASUREMENT = re.compile(rf'(?<![\w.])({QUANTITY_NUMBER})\s*(min|h|s)\s*(?:\^\s*[−-]\s*1|⁻¹)(?![A-Za-z0-9])')
RATE_VALUE = r'\d+(?:\.\d+)?'
RATE_LABEL = r'[A-Z][A-Z\d-]*\s+\d+'
LABELED_RATE = re.compile(rf'(?<![\d.])({RATE_VALUE})\s*%\s+for\s+({RATE_LABEL})\b')
LIST_JOIN = r'\s*(?:[,·]|및|와|과)\s*'
PARALLEL_RATES_KO = re.compile(
    rf'(?<![A-Za-z\d])(?P<labels>{RATE_LABEL}(?:{LIST_JOIN}{RATE_LABEL})+)'
    r'\s*(?:의\s*(?:비율|[가-힣]{1,8}[률율]|정확도))?\s*(?:은|는|이|가|에서(?:는)?)?\s*각각\s*'
    rf'(?P<rates>{RATE_VALUE}\s*%(?:{LIST_JOIN}{RATE_VALUE}\s*%)+)')
ATTRIBUTIVE_TIME = re.compile(r'(?<=\d)[-‐‑](?=(?:second|minute|hour)s?\b)', re.I)


def quantities(text):
    # A numbered formulation followed by a comma is not a dose in a shared unit list.
    # In "84% for model 1 and 87%" the label ends the first observation.
    # Keep an explicit separator so the list expander cannot infer a unit for its ID.
    text = LABELED_RATE.sub(r'\1% ; ', text)
    # A suspended hyphen shares the final time unit (e.g. 6- and 12-hour).
    text = re.sub(r'(?<=\d)[-‐‑](?=\s+(?:and|or)\s+\d+(?:\.\d+)?[-‐‑ ](?:hours?|minutes?|seconds?)\b)', '', text, flags=re.I)
    text = ATTRIBUTIVE_TIME.sub(' ', REFERENCE_LABEL.sub(' ', IDENTIFIER.sub(' ', written_durations(text))))
    text = KOREAN_TIME.sub(lambda match: ' h' if (match[1] or match[2]) == '시간' else ' min', text)
    scientific = Counter()
    for match in SCIENTIFIC.finditer(text):
        base, caret, superscript = match.groups()
        exponent = (caret or superscript.translate(SUPERSCRIPT)).replace('−', '-').lstrip('+')
        suffix = text[match.end():].lstrip()
        inverse = INVERSE_TIME.match(suffix)
        unit = re.match(rf'({UNIT_GROUP})(?![A-Za-z0-9])', suffix)
        cell_count = re.match(r'(?:cells?\b|(?:개의?\s*)?세포(?!막|질|주기))', suffix)
        if inverse:
            scientific[(f'{base}e{exponent}', inverse['unit'] + '⁻¹')] += 1
        elif cell_count:
            scientific[(f'{base}e{exponent}', 'cell')] += 1
        elif unit:
            scientific[(f'{base}e{exponent}', normalize_unit(unit[1]))] += 1
    text = SCIENTIFIC.sub(' ', text)
    rates = Counter((m[1].replace('−', '-'), m[2] + '⁻¹') for m in RATE_MEASUREMENT.finditer(text))
    text = RATE_MEASUREMENT.sub(' ', text)
    def expand(match):
        # Normalize interval delimiters before reading signed values so 5–10
        # is a range from positive 5 to positive 10, never a negative endpoint.
        sequence = re.sub(r'(?<=\d)\s*[–—-]\s*(?=[+−-]?\d)', ' to ', match[1])
        return '; '.join(f'{value} {match[2]}' for value in re.findall(QUANTITY_NUMBER, sequence))

    text = CONJOINED_QUANTITIES.sub(expand, text)
    return rates + scientific + Counter((value.replace('−', '-'), normalize_unit(unit)) for value, unit in QUANTITY.findall(text))


def expand_order_magnitudes(text):
    def factor(match):
        count = match[1]
        exponent = int(count) if count.isascii() and count.isdecimal() else COUNT_WORDS[count.lower()]
        return f'{10 ** exponent:,}-fold'

    return ORDER_MAGNITUDE.sub(factor, text)


def token_counts(text):
    scales = {'': 0, 'K': 3, 'M': 6, 'B': 9}
    counts = Counter()
    for number, suffix in TOKEN_COUNT.findall(text):
        whole, _, fractional = number.replace(',', '').partition('.')
        scale = scales[suffix.upper()] - len(fractional)
        digits = (whole + fractional).lstrip('0') or '0'
        while len(digits) > 1 and digits.endswith('0'):
            digits = digits[:-1]
            scale += 1
        counts[(digits, scale if digits != '0' else 0)] += 1
    return counts


def number_tokens(text):
    text = normalized_pdf_words(written_durations(text))
    text = re.sub(r'\b(?:equal to|equals?|is|are)\s+zero\b', ' 0 ', text, flags=re.I)
    text = re.sub(r'(?<=\bt)1⁄2', '½', text)
    text = WRITTEN_CALENDAR_DURATION.sub(lambda m: f'{COUNT_WORDS[m[1].lower()]} {m[2]}', text)
    if STUDY_ARM.search(text) and (STUDY_FRAME.search(text) or ARM_EXPOSURE.search(text)):
        text = study_arm_names(text, text)
    if STUDY_FRAME.search(text):
        text = NUMBERED_ARM.sub(lambda m: f' {COUNT_WORDS.get(m[1].lower(), m[1])} ', text)
    text = FIGURE_PANEL.sub(r' \1 \2 ', text)
    text = INVERSE_TIME.sub(' ', text)
    text = MONTH_YEAR.sub(lambda match: f' {MONTH_NUMBERS[match[1]]} {match[2]} ', text)
    text = PHASE_COMBINATION.sub(
        lambda match: f'phase {ROMAN_PHASES[match[1].upper()]}/{ROMAN_PHASES[match[2].upper()]} {match[3] or ""}', text
    )
    text = CLINICAL_PHASE.sub(lambda match: f'phase {ROMAN_PHASES[match[1].upper()]}', text)
    text = KOREAN_PHASE.sub(lambda match: f' {ROMAN_PHASES[match[1].upper()]}상', text)
    text = ROMAN_TRIAL_STAGE.sub(lambda match: f' {ROMAN_PHASES[match[1].upper()]}상 {match[2]}', text)
    text = ARABIC_ORDINAL.sub(r' \1 ', text)
    text = re.sub(r'\b(?:twice|double)(?=\s+(?:that|for|as|the|daily|weekly|a\s+(?:day|week|month|year))\b)', ' 2 ', text, flags=re.I)
    text = re.sub(r'\bonce(?=\s+(?:daily|weekly|monthly)\b)', ' 1 ', text, flags=re.I)
    text = re.sub(r'\b(proteins?)(\d+)(?=\s*\()', r'\1 \2', text, flags=re.I)
    text = re.sub(r'\bfirst[- ]in[- ](?:man|men|human)\b|최초(?:의)?\s*(?:인간|사람)\s*대상', ' 1 ', text, flags=re.I)
    text = COMPOUND_COUNT.sub(
        lambda match: f' {TENS[match[1].lower()] + COUNT_WORDS.get((match[2] or "").lower(), 0)} ', text
    )
    text = REPLICATE_PHRASE.sub(lambda match: f' {REPLICATES[match[1].lower()]} ', text)
    text = re.sub(r'\b(one|two|three|four|five)\s+decades?\b',
                  lambda match: f' {COUNT_WORDS[match[1].lower()] * 10} years ', text, flags=re.I)
    # Ordinal phrases can be expressed as a word or a digit in translation.
    text = re.sub(r'\bfirst(?=[-\s]+(?:in[-\s]+pediatric|evaluation|optimization|mechanistic\s+representation|PBPK)\b)', '1', text, flags=re.I)
    text = re.sub(r'다시\s*한\s*번(?!째)', '다시', text)
    text = re.sub(r'\b(?:fewer|less|more)\s+than\s+(' + '|'.join(COUNT_WORDS) + r')\b',
                  lambda match: f' {COUNT_WORDS[match[1].lower()]} ', text, flags=re.I)
    text = re.sub(r'(?<![가-힣])(?:처음으로|(?:(?:제)?1\s*차|초회|첫\s*번째)(?=\s*통과))',
                  ' 1 ', text)
    text = re.sub(r'\bfirst[-‐‑– ]pass\b', ' 1 ', text, flags=re.I)
    text = re.sub(r'(?<![가-힣])(?:단일|단\s*하나의)(?=\s*(?:파라미터|매개\s*변수|모수))', ' 1 ', text)
    text = re.sub(r'(?<![가-힣])다섯(?=\s*(?:개|가지|명|회|건))', ' 5 ', text)
    text = RESEARCH_COUNT.sub(lambda match: str(COUNT_WORDS[match[1].lower()]) + ' ', text)
    text = COORDINATED_COUNT.sub(lambda match: str(COUNT_WORDS[match[1].lower()]) + ' ', text)
    text = TRIAL_GROUP_COUNT.sub(lambda match: str(COUNT_WORDS[match[1].lower()]) + ' ', text)
    text = WRITTEN_COUNT.sub(lambda match: str(COUNT_WORDS[match[1].lower()]) + ' ', text)
    text = KOREAN_TRIAL_COUNT.sub(lambda m: str(2 if m[1] == '양' else '한두세네'.index(m[1]) + 1) + ' ', text)
    text = KOREAN_LAYOUT_COUNT.sub(lambda match: f' {"한두세네".index(match[1] or match[2]) + 1} '
                                   if match[2] != '단일' else ' 1 ', text)
    text = WRITTEN_KOREAN_COUNT.sub(lambda match: str('한두세네'.index(match[1]) + 1), text)
    text = RESEARCH_KOREAN_COUNT.sub(lambda match: str('한두세네'.index(match[1]) + 1) + ' ', text)
    text = re.sub(r'(?<![가-힣])([두세네])\s+(?=평가(?:\s|에서|의|를|가))',
                  lambda m: f' {"두세네".index(m[1]) + 2} ', text)
    text = re.sub(r'단일(?=\s*(?:구획|(?:방출|릴리스)\s*(?:매개\s*변수|모수)))|첫\s*번째', ' 1 ', text)
    text = re.sub(r'두\s*번째', ' 2 ', text)
    text = re.sub(r'세\s*번째', ' 3 ', text)
    text = CITATION_PAGE.sub(r' \1 \2 ', text)
    text = re.sub(r'\b(?:second world war|segunda guerra mundial)\b', ' 2 ', text, flags=re.I)
    text = re.sub(r'\b(?:first world war|primeira guerra mundial)\b', ' 1 ', text, flags=re.I)
    scientific = Counter(
        (base, (caret or superscript.translate(SUPERSCRIPT)).replace('−', '-').lstrip('+'))
        for base, caret, superscript in SCIENTIFIC.findall(text)
    )
    plain = SCIENTIFIC.sub(' ', text)
    # A duration can appear as either "8 s" or "8초".
    plain = re.sub(r'(?<=\d)\s*초(?=(?:로|에|간|의)?(?:\W|$))', ' s ', plain)
    spaced = QUANTITY.sub(lambda match: f' {match[1]} {normalize_unit(match[2])} ', plain)
    return Counter(NUMBERS.findall(spaced)), scientific


def dose_routes(text):
    bindings = Counter()
    for clause in DOSE_CLAUSE.split(text):
        routes = [route for route, pattern in ROUTES.items() if pattern.search(clause)]
        if len(routes) == 1:
            for (value, unit), count in quantities(clause).items():
                if unit in {'mg/kg', 'μg/kg', 'g/kg', 'mg'}:
                    bindings[routes[0], value, unit] += count
    return bindings


_ENGLISH_WORD = r"[A-Za-z]+(?:[-'][A-Za-z]+)*"
_ENGLISH_RUN = re.compile(rf"{_ENGLISH_WORD}(?:[\s,;:]+{_ENGLISH_WORD}){{7,}}")
_PROSE_WORDS = frozenset('the a an is are was were has have had this these that those which who with from for of in to by as and or can could must should'.split())


def contains_copied_prose(source, translation, keep_terms=None):
    # Look for an unchanged stretch of English prose rather than scoring the
    # Latin alphabet itself: names, symbols and selected terms may stay English.
    if keep_terms is not None:
        source = keep_terms.sub('|', source)
        translation = keep_terms.sub('|', translation)

    def phrases(text):
        for run in _ENGLISH_RUN.finditer(text):
            words = re.findall(_ENGLISH_WORD, run[0].lower())
            for start in range(len(words) - 7):
                phrase = words[start:start + 8]
                if len(_PROSE_WORDS.intersection(phrase)) >= 3:
                    yield tuple(phrase)

    return not set(phrases(translation)).isdisjoint(phrases(source))


def multipart_ratios(text):
    return Counter(re.sub(r'\s+', '', value) for value in re.findall(MULTIPART_RATIO, text))


def retry_literals(text):
    return protect_literals(written_durations(expand_order_magnitudes(text)))[1]


DOSE_SUBJECT = re.compile(r'(\d+(?:\.\d+)?)\s*mg/kg\s+in (?:the )?(mouse|mice|rats?|dogs?)\b', re.I)
DOSE_SUBJECT_KO = re.compile(r'(?<![가-힣A-Za-z])(생쥐|마우스|랫드|래트|쥐|개|mouse|mice|rats?|dogs?)'
                             r'\s*(?:에서|에게|에(?=\s)|의\s*경우)', re.I)
SPECIES = dict.fromkeys(('mouse', 'mice', '생쥐', '마우스'), 'mouse') | dict.fromkeys(
    ('rat', 'rats', '랫드', '래트', '쥐'), 'rat') | dict.fromkeys(('dog', 'dogs', '개'), 'dog')


def preserves_dose_subjects(source, target):
    source_rows = DOSE_SUBJECT.findall(source)
    expected = Counter((SPECIES[name.lower()], dose) for dose, name in source_rows)
    if len({name for name, dose in expected}) < 2:
        return True
    anchors = list(DOSE_SUBJECT_KO.finditer(target))
    if not anchors:
        # Alternative word orders are not evidence that a dose was swapped.
        return True
    actual = Counter()
    for i, anchor in enumerate(anchors):
        end = anchors[i + 1].start() if i + 1 < len(anchors) else len(target)
        for dose in re.findall(r'(\d+(?:\.\d+)?)\s*mg\s*/\s*kg', target[anchor.end():end], re.I):
            actual[SPECIES[anchor[1].lower()], dose] += 1
    return not (expected - actual)


def preserves_scientific_context(source, target):
    if re.search(r'\bun[- ]?conjugated\b', source, re.I) and not re.search(
        r'(?:비|미)\s*(?:접합|결합|포합)|(?:접합|결합|포합)\s*(?:되지|하지)\s*않|un[- ]?conjugated', target, re.I
    ):
        return False
    if not preserves_dose_subjects(source, target):
        return False
    rates = LABELED_RATE.findall(source)
    if len(rates) >= 2:
        remaining = Counter(rates)
        for match in PARALLEL_RATES_KO.finditer(target):
            labels = re.findall(RATE_LABEL, match['labels'])
            values = re.findall(RATE_VALUE, match['rates'])
            if len(labels) == len(values):
                remaining.subtract(zip(values, labels))
        for (value, label), count in remaining.items():
            if count <= 0:
                continue
            name, percent = re.escape(label), re.escape(value) + r'\s*%'
            if not re.search(rf'(?<![A-Za-z0-9]){name}\s*(?:의\s*경우|에서는|에서|은|는|에\s*대한|[를을]\s*위해)?\s*[:,]?\s*{percent}'
                             rf'|(?<![\d.]){percent}\s*\(\s*{name}\s*\)', target):
                return False
    if re.search(r'\bin[- ]vivo\b', source, re.I) and not re.search(r'\bin[- ]vitro\b', source, re.I):
        if re.search(r'생체\s*외|시험관\s*내|\bin[- ]vitro\b', target, re.I):
            return False
    source_fig = re.search(r'\b(?:as shown|as illustrated) in fig(?:ure)?\.?\s+(\d+)\b', source, re.I)
    if source_fig and not re.search(rf'(?:그림|도표|도|fig(?:ure)?\.?)\s*{source_fig[1]}(?!\d|\.\d)', target, re.I):
        return False
    # Tissue and circulating plasma are distinct sampling compartments. Only
    # veto a conflicting rendering when the source does not also discuss tissue.
    if (re.search(r'\bsystemic plasma (?:concentrations?|levels?)\b', source, re.I)
            and not re.search(r'\btissues?\b', source, re.I)
            and re.search(r'(?:조직|체계적(?:인)?)\s*(?:혈장|플라[스즈]마)\s*(?:농도|수준)', target)
            and not re.search(r'전신|systemic', target, re.I)):
        return False
    comparison = IMPLICIT_COMPARISON.search(source)
    if comparison:
        for group, value in (('first', 'a'), ('second', 'b')):
            name, amount = re.escape(comparison[group]), re.escape(comparison[value])
            after = (rf'(?<![A-Za-z0-9]){name}(?![A-Za-z0-9])'
                     rf'(?:\s*\(\s*그림\s*\d+[A-Z]?\s*\))?'
                     rf'\s*(?:의\s*경우|에서는|에\s*대한|에\s*대해|[을를]?\s*위(?:한|해)|은|는|이|가|의)?'
                     rf'\s*{amount}(?![\d.])')
            before = rf'(?<![\d.]){amount}\s*\(\s*{name}\s*\)'
            if not re.search(f'(?:{after}|{before})', target):
                return False
    return ((not INTENSITY.search(source) or KO_INTENSITY.search(target))
            and (not OLDER_WITH_FRAILTY.search(source) or
                 re.search(r'노인|고령|older adults', target, re.I) and
                 re.search(r'노쇠|허약|취약|연약|frailty', target, re.I))
            and (not INHIBITOR_CONDITIONS.search(source) or
                 re.search(r'있는\s*조건과\s*없는\s*조건|있을\s*때와\s*없을\s*때|유무', target)))


def preserves_group_sizes(source, target):
    source_sizes = labeled_group_sizes(source)
    return not source_sizes or source_sizes == labeled_group_sizes(target)


def preserves_source_literals(source, candidate):
    # Prefer a review candidate that preserves source quantities and notation.
    normalize = lambda text: re.sub(r'\s+', '', text)
    return (quantities(source) == quantities(candidate)
            and multipart_ratios(source) == multipart_ratios(candidate)
            and preserves_group_sizes(source, candidate)
            and Counter(SIGNED_NEGATIVE.findall(source)) == Counter(SIGNED_NEGATIVE.findall(candidate))
            and Counter(map(normalize, re.findall(SCIENTIFIC_RELATION, source))) ==
            Counter(map(normalize, re.findall(SCIENTIFIC_RELATION, candidate))))


def figure_panels(text):
    panels = Counter()
    for match in FIGURE_PANEL.finditer(text):
        number, first = match.groups()
        panels[number, first.lower()] += 1
        suffix = re.match(r'(?:,\s*[A-Za-z](?=\s*(?:[,;)\]]|$)))+', text[match.end():])
        if suffix:
            panels.update((number, letter.lower()) for letter in re.findall(r'[A-Za-z]', suffix[0]))
    return panels


# Treat dense "group — metric: value, metric: value; ..." runs as data.
# The prose before the colon must receive a separate translation. No narrative
# words, unparsed chunks or approximate numeric substitutions may be dropped.
STAT_LABEL = r'[A-Z][A-Z0-9_/-]{0,13}'
STAT_PAIR = rf'{STAT_LABEL}\s*[:=]\s*[+−-]?\d+(?:\.\d+)?\s*(?:%|[µμmkn]?g(?:/[mLd]+)?|mL|h)?'
STAT_ROW = re.compile(rf'(?:{STAT_LABEL}\s*[-–—:]\s*)?{STAT_PAIR}(?:\s*,\s*{STAT_PAIR})*')
# Check the relationship too. A multiset of numbers cannot distinguish two
# groups whose estimates have simply traded places.
INDEXED_VALUE = re.compile(
    r'(?<![\d.])([−+-]?\d+(?:\.\d+)?)\s*(?:-?fold|배)?\s*\(\s*'
    r'([A-Za-z][A-Za-z0-9]*_\{[A-Za-z0-9/-]+\})\s*\)', re.I)
LABELED_VALUE = re.compile(
    rf'(?<![A-Za-z0-9])({STAT_LABEL})\s*[:=]\s*([+−-]?\s*\d+(?:\.\d+)?)\s*(%|[µμmkn]?g(?:/[mLd]+)?|mL|h)?(?![A-Za-z\d.])')


def changed_bindings(source, translation):
    for pattern in (INDEXED_VALUE, LABELED_VALUE):
        groups = pattern.findall(source)
        if len(groups) < 2:
            continue
        def keys(rows):
            return Counter(tuple(re.sub(r'\s+', '', s).replace('−', '-') for s in row) for row in rows)
        if keys(groups) - keys(pattern.findall(translation)):
            return True
    return False


CORRELATION_TAIL = re.compile(
    r'(.+?)\s+(\(\s*[rRρ][²2]?\s*=\s*[+−-]?\d*\.\d+,\s*[pP]\s*(?:=\s*)?[=<>≤≥]\s*\d*\.?\d+\s*\)'
    r'(?:\s*\(\s*(?:S?\d+[A-Z]?\s+)?Fig(?:ure)?\.?\s*(?:S?\d+[a-z]?)?\s*\))?[.]?)')


def statistical_tail(text):
    intro, sep, tail = text.partition(':')
    if not sep or len(re.findall(r'\b[a-z]{3,}\b', intro, re.I)) < 4:
        return None
    rows = tail.strip().removesuffix('.').split(';')
    if len(rows) < 2 or not all(STAT_ROW.fullmatch(row.strip()) for row in rows):
        return None
    return intro.strip(), tail.strip()


def signed_percentages(source, text):
    # Repair a missing minus only for a unique, unchanged percentage. Never
    # infer a sign from position, a range, or repeated absolute magnitudes.
    pattern = r'(?<![\d.])(\d+(?:\.\d+)?)\s*%'
    if not re.search(r'[−-]\s*\d', source):
        return text
    before, after = (Counter(re.findall(pattern, s)) for s in (source, text))
    for m in re.finditer(r'(?<![\w.])(?:−|-)\s*(\d+(?:\.\d+)?)\s*%', source):
        value = m[1]
        if before[value] != 1 or after[value] != 1 or re.search(r'\d\s*$', source[:m.start()]):
            continue
        target = re.search(r'(?<![\w.])(?:⁇\s*)?'+re.escape(value)+r'\s*%', text)
        if target and not re.search(r'[\d+−–~-]\s*$', text[:target.start()]):
            text = text[:target.start()] + '−' + target[0].lstrip('⁇ ') + text[target.end():]
    return text


def coverage_gap(source, translation):
    # Conservative independent backstop for candidates containing just a
    # numeric list or a tiny translated fragment. Count words, not token IDs.
    words = re.findall(r'\b[a-z]{3,}\b', source)
    if len(words) < 7:
        return False
    hangul = len(re.findall('[가-힣]', translation))
    if hangul < min(12, len(words)) and hangul < len(words) * .7:
        return True
    # Used also for external candidates, which may span intact source sentences.
    clauses = [s for s in sentences(source) if len(re.findall(r'\b[a-z]{2,}\b', s)) >= 5]
    if len(clauses) > 1:
        endings = re.findall(r'[가-힣][.!?](?=\s|$)', translation)
        return len(endings) < len(clauses) and hangul < len(words) * 1.7
    return False


def rejection_reason(source, translation, keep_context=False, keep_terms=None):
    alphabet = '[가-힣]' if KOREAN else '[A-Za-zÀ-ÖØ-öø-ÿ]'
    if not re.search(alphabet, translation) or '⁇' in translation or '\ufffd' in translation:
        return 'invalid_translation'
    if KOREAN and changed_bindings(source, translation):
        return 'scientific_binding_changed'
    if KOREAN and re.search(r'\b(?:advantage|superiority)\b', source, re.I) and not re.search(
            r'유리|유익|이점|우세|우위|우월|우수|장점|더\s*나|혜택|강점|유효성|advantage|superiority', translation, re.I):
        return 'incomplete_prose'
    if KOREAN and coverage_gap(source, translation) and not (keep_terms and (
            keep_terms.targets(source) if isinstance(keep_terms, Terminology) else keep_terms.findall(source))):
        return 'incomplete_prose'
    if KOREAN and (series := statistical_tail(source)):
        if not translation.rstrip().endswith(series[1]):
            return 'scientific_binding_changed'
    if KOREAN and measurement_anchors.physical_mismatch(source, translation):
        return 'quantity_or_unit_changed'
    if KOREAN and measurement_anchors.broken_notation(source,translation,keep_terms):
        return 'scientific_binding_changed'
    if (not KOREAN and source.strip().casefold() == translation.strip().casefold()) or contains_copied_prose(source, translation, keep_terms):
        return 'copied_source_prose'
    recruitment = RECRUITMENT_CLAUSE.fullmatch(source) if KOREAN else None
    dates = FULL_DATE.findall(source) if recruitment else []
    if dates:
        expected = Counter((int(year), MONTH_NUMBERS[month.title()], int(day)) for day, month, year in dates)
        actual = Counter(tuple(map(int, date)) for date in KOREAN_FULL_DATE.findall(translation))
        actual.update((int(year), MONTH_NUMBERS[month.title()], int(day))
                      for day, month, year in FULL_DATE.findall(translation))
        if expected - actual:
            return 'number_changed'
    grade = ASA_RANGE.search(source) if KOREAN else None
    if grade:
        shown = ASA_RANGE.search(translation)
        normalize_grade = lambda match: tuple(roman.translate(ROMAN_GRADE).upper() for roman in match.groups())
        if not shown or normalize_grade(shown) != normalize_grade(grade):
            return 'notation_changed'
    if recruitment and not re.search(r'등록|모집|포함', translation):
        return 'scientific_context_missing'
    if recruitment and re.search(r'\bhead and neck surgery\b', recruitment['site'] or '', re.I):
        if not re.search(r'두경부\s*외과|머리\s*(?:와|및|그리고)\s*목\s*수술', translation):
            return 'scientific_context_missing'
    if multipart_ratios(source) != multipart_ratios(translation):
        return 'notation_changed'
    if not preserves_group_sizes(source, translation):
        return 'number_changed'
    if Counter(INLINE_MATH_ID.findall(source)) != Counter(INLINE_MATH_ID.findall(translation)):
        return 'notation_changed'
    if Counter(re.findall(WEB_URL, source)) != Counter(re.findall(WEB_URL, translation)):
        return 'notation_changed'
    normalize_relation = lambda text: re.sub(r'\s+', '', text)
    if Counter(map(normalize_relation, re.findall(SCIENTIFIC_RELATION, source))) != Counter(
        map(normalize_relation, re.findall(SCIENTIFIC_RELATION, translation))
    ):
        return 'notation_changed'
    if Counter(re.findall(r'[≪≫≤≥≈≠]', THRESHOLD.sub('', source))) != Counter(re.findall(r'[≪≫≤≥≈≠]', THRESHOLD.sub('', translation))):
        return 'notation_changed'
    for literal in (RAISED_LABEL, STRAIN_MARKER, CHEMICAL_LABEL):
        if Counter(re.findall(literal, source)) != Counter(re.findall(literal, translation)):
            return 'notation_changed'
    pk_label = rf'\(\s*({PK_SYMBOL})\s*\)'
    if Counter(re.sub(r'\s+', '', value) for value in re.findall(pk_label, source)) != Counter(
        re.sub(r'\s+', '', value) for value in re.findall(pk_label, translation)
    ):
        return 'notation_changed'
    if figure_panels(source) != figure_panels(translation):
        return 'reference_identifier_changed'
    carotene = Counter(CAROTENE_SOURCE.findall(source))
    if carotene and (carotene != Counter(re.findall(r'([αβ])-(?:carotene\b|카로틴)', translation, re.I)) or
                     set(re.findall(r'[αβ](?=\s*[-‐‑–])', translation)) - set(re.findall(r'[αβ]', source))):
        return 'chemical_name_changed'
    glycans = Counter((letter.lower(), name.lower()) for letter, name in GLYCAN_SOURCE.findall(source))
    if glycans and glycans != Counter(
        (GREEK_NAMES.get(letter.lower(), letter.lower()), GLYCAN_NAMES.get(name.lower(), name.lower()))
        for letter, name in GLYCAN_TARGET.findall(translation)
    ):
        return 'chemical_name_changed'
    normalize_id = lambda text: re.sub(r'[‐‑–]', '-', text)
    if Counter(map(normalize_id, IDENTIFIER.findall(source))) != Counter(map(normalize_id, IDENTIFIER.findall(translation))):
        return 'identifier_changed'
    if Counter(FORMULA_LITERAL.findall(source)) != Counter(FORMULA_LITERAL.findall(translation)):
        return 'notation_changed'
    if Counter(INVERSE_TIME.findall(source)) != Counter(INVERSE_TIME.findall(translation)):
        return 'quantity_or_unit_changed'
    qsource, qtarget = measurement_anchors.verified_projection(source, translation) if KOREAN else (source, translation)
    if quantities(qsource) != quantities(qtarget) or (
        Counter(SIGNED_NEGATIVE.findall(source)) != Counter(SIGNED_NEGATIVE.findall(translation))
    ):
        return 'quantity_or_unit_changed'
    source_doses = dose_routes(source)
    if KOREAN and len({route for route, _, _ in source_doses}) > 1 and source_doses != dose_routes(translation):
        return 'dose_route_changed_or_unclear'
    counts = number_tokens if KOREAN else lambda text: Counter(NUMBERS.findall(text))
    if KOREAN and token_counts(source) != token_counts(translation):
        return 'number_changed'
    for_compare = (source, translation)
    if KOREAN and OUTCOME_ORDER.search(source):
        target_orders = {'일차': ' 1 ', '주요': ' 1 ', '이차': ' 2 ', '일차및이차': ' 1 2 '}
        for_compare = (
            OUTCOME_ORDER.sub(lambda match: ' 1 2 ' if ' and ' in match[1].lower()
                              else ' 1 ' if match[1].lower() == 'primary' else ' 2 ', source),
            KOREAN_OUTCOME_ORDER.sub(lambda match: target_orders[re.sub(r'\s+', '', match[1])], translation),
        )
    if KOREAN and PRIMARY_CARE_LEVEL.search(source):
        english, korean = for_compare
        for_compare = (PRIMARY_CARE_LEVEL.sub('1', english), re.sub(r'(?<![가-힣])일\s*차', ' 1 ', korean))
    if KOREAN and PREVENTION_LEVEL.search(source):
        wanted = Counter({'primary': '1', 'secondary': '2', 'tertiary': '3'}[term.lower()]
                         for term in PREVENTION_LEVEL.findall(source))
        shown = Counter({'일': '1', '이': '2', '삼': '3'}.get(term, term)
                        for term in KOREAN_PREVENTION_LEVEL.findall(translation))
        if shown and shown != wanted:
            return 'number_changed'
        english, korean = for_compare
        for_compare = (english, KOREAN_PREVENTION_LEVEL.sub('', korean))
    if KOREAN and ORDER_MAGNITUDE.search(source):
        for_compare = tuple(MAGNITUDE_FACTOR.sub(lambda match: ' ' + match[1].replace(',', '') + ' ',
                                                expand_order_magnitudes(text)) for text in for_compare)
    if KOREAN:
        for_compare = tuple(TOKEN_COUNT.sub(' ', text) for text in for_compare)
    if counts(for_compare[0]) != counts(for_compare[1]):
        return 'number_changed'
    if Counter(SIGNIFICANCE.findall(source)) != Counter(SIGNIFICANCE.findall(translation)):
        return 'quantity_or_unit_changed'
    if THRESHOLD.search(source):
        labels = {threshold_label(source[:m.start()]) for m in THRESHOLD.finditer(source)}
        if threshold_bindings(source, labels=labels) != threshold_bindings(translation, KOREAN, labels):
            return 'notation_changed'
    if KOREAN and not preserves_scientific_context(source, translation):
        return 'scientific_context_missing'
    if KOREAN and MEAN_AND_SD.search(source) and not ('±' in translation and re.search(r'평균.*표준\s*편차', translation)):
        return 'quantity_or_unit_changed'
    if any(translation.count(symbol) != source.count(symbol) for symbol in INLINE_SLOPE.findall(source)):
        return 'notation_changed'
    if Counter(CITATION_PAGE.findall(source)) != Counter(CITATION_PAGE.findall(translation)):
        return 'reference_identifier_changed'
    if Counter(map(normalize_unit, UNITS.findall(source))) - Counter(map(normalize_unit, UNITS.findall(translation))):
        return 'quantity_or_unit_changed'
    has_vivo = IN_VIVO.search(source)
    has_vitro = IN_VITRO.search(source)
    if KOREAN and (keep_context or (has_vivo and has_vitro)):
        vivo = IN_VIVO.search(translation) or VIVO_KO.search(VITRO_KO.sub('', translation))
        vitro = IN_VITRO.search(translation) or VITRO_KO.search(translation)
        if (has_vivo and not vivo) or (has_vitro and not vitro):
            return 'experimental_context_changed'
    return None


def normalized_pdf_words(text):
    # A PDF hyphen bullet used as an inline separator is unknown to some models.
    text = re.sub(r'(?<=[^\W\d_])\s+⁃\s+(?=[^\W\d_])', ' - ', text)
    return re.sub(
        r'\b(one|two|three|four|multi|time|dose|high|low|[xyz])[-‐‑]\s+(?=dimensional\b|consuming\b|dependent\b|axis\b)',
        r'\1-', text, flags=re.I,
    )


def verbal_product_input(text):
    # Keep both operands of a verbal product together. Restrict the rewrite
    # to a complete, unqualified definition with a simple named multiplier.
    product = re.fullmatch(r'((?:[\w-]+ ){0,3}(?:clearance|rate|volume|dose)) is '
                           r'(the (?:fraction|proportion) of [^,;.=!?]{3,130}?) multiplied by '
                           r'(?:the )?((?:(?:total|renal|hepatic|systemic|plasma|mean|daily) ){0,2}'
                           r'(?:clearance|rate|volume|dose))(\.?)', text, re.I)
    if product and not re.search(r'\b(?:not|never|except|unless|plus|minus|divided|multiplied)\b', product[2], re.I):
        return f'{product[1]} = {product[3]} × {product[2]}{product[4]}'
    return text


def model_input(text):
    text = normalized_pdf_words(text)
    if recruitment := RECRUITMENT_CLAUSE.fullmatch(text):
        cohort, qualifier, verb, start, end, site = recruitment.groups()
        site = re.sub(r'\s+in the study$', '', site or '', flags=re.I)
        site = re.sub(r'(?<=Otorhinolaryngology)\s+[-–]\s+(?=Head and Neck Surgery\b)', ' and ', site, flags=re.I)
        text = f'From {start} to {end}, {cohort} {verb}{site}. They {qualifier}.'
    text = ASA_RANGE.sub(lambda m: f'ASA grades {m[1]} to {m[2]}'.translate(ROMAN_GRADE), text)
    text = re.sub(r'\b(systolic|diastolic) BP\b', r'\1 blood pressure', text, flags=re.I)
    text = re.sub(r'\burinary (amounts?)\b', r'\1 in the urine', text, flags=re.I)
    # "Input" can denote either quantity or rate. Expand only when the
    # author explicitly qualifies the speed of entry into the compartment.
    text = re.sub(r'\bdrug input into (the (?:systemic circulation|bloodstream|circulation))'
                  r'(?=,\s*(?:no matter how|however) (?:slow|fast|rapid)\b)',
                  r'the rate at which the drug enters \1', text, flags=re.I)
    text = verbal_product_input(text)
    text = re.sub(r'\b(fraction|proportion) of (?:the )?((?:PXQ|QZX)\d{4}) excreted unchanged\b',
                  r'\1 of \2 that is excreted in unchanged form', text, flags=re.I)
    text = re.sub(r'\b(?:i\.?v\.?|intravenous) bolus dose excreted unchanged\b',
                  'dose excreted as unchanged drug after intravenous bolus administration', text, flags=re.I)
    text = re.sub(r'[μµ]\s+(?=(?:mol|[gLlMm])(?![A-Za-z]))', 'μ', text)
    text = re.sub(r'\bin vitro\s*[-‐‑–/]\s*in vivo\b', 'in vitro and in vivo', text, flags=re.I)
    text = re.sub(r'(?<=\w)\s+®', '®', text)
    text = re.sub(r'\b([A-Z]{2,})\s+−\s+([A-Z]{2,}\d+[A-Za-z0-9]*)\b', r'\1-\2', text)
    text = INLINE_SLOPE.sub(r'with a slope of \1', text)
    text = MODEL_METABOLITES.sub(r'\1 that included \2 and its metabolites', text)
    text = LIMITED_CONTRIBUTION.sub(
        lambda match: f"{match['copula']} mainly caused by {match['main']}, while {match['minor']} contributed very little",
        text)
    text = re.sub(r'\bdissect(?=\s+the inhibitory effects?\b)', 'analyze', text, flags=re.I)
    text = re.sub(r'\bmicro-\s*(?:vs\.?|versus)\s*therapeutic dose\b',
                  'microdose compared with the therapeutic dose', text, flags=re.I)
    text = re.sub(r'\bThe higher magnitude of (.{2,55}\bratio) (at [^,;]{3,90}) is consistent with\b',
                  r'The fact that the \1 was higher \2 is consistent with', text, flags=re.I)
    comparison = IMPLICIT_COMPARISON.search(text)
    if comparison:
        offset = comparison.end('a')
        text = text[:offset] + f" for {comparison['first']}" + text[offset:]
    if MEAN_AND_SD.search(text) and re.search(r'\bunless otherwise specified\.$', text, re.I):
        prefix = re.sub(r'\s+unless otherwise specified\.$', '', text, flags=re.I)
        text = 'Unless otherwise specified, ' + prefix[0].lower() + prefix[1:] + '.'
    text = re.sub(r"\bStudents\s*[’']\s*t\s*-\s*test\b", "Student's t-test", text, flags=re.I)
    text = re.sub(r'\b([tUF])\s*-\s*test\b', r'\1-test', text)
    return text


def title_input(text):
    match = PREDICTIVE_TITLE.fullmatch(text)
    if not match:
        purpose = MODEL_PURPOSE.fullmatch(text)
        if purpose:
            return f"{purpose['model']} for prediction of {purpose['end']}."
        predictor = re.fullmatch(r'(.+?:\s+)?(.+?\bmodels?)\s+predicts?\s+(.+)', text, flags=re.I)
        if predictor:
            return f"{predictor[1] or ''}Prediction of {predictor[3]} using {predictor[2]}."
        return text
    qualifier = 'simultaneous ' if match['simultaneous'] else ''
    model_phrase = re.sub(r'^(?:a|an|the)\s+', '', match['model'], flags=re.I)
    return f"A {model_phrase} for the {qualifier}prediction of {re.sub(r'^the ', '', match['end'])}, using {match['topic']}."


SCIENTIFIC_TERM_CORRECTIONS = (
    (r'^(?!.*\bsynthetic\b).*\bsystolic\s+(?:BP|blood pressure)\b', r'합성\s*(?:혈압|BP)', '수축기 혈압'),
    (r'\bdiastolic\s+(?:BP|blood pressure)\b', r'확장기\s*(?:이완기\s*)?혈압', '이완기 혈압'),
    (r'\badenotonsillectomy\b', r'(?i:adenotonsillectomy)|아데노\s*톤실\s*절제술|선천성\s*절제술', '편도·아데노이드 절제술'),
    (r'\bhead and neck surgery\b', r'머리\s*(?:와|및|그리고)\s*목\s*수술', '두경부외과'),
    (r'\brenal clearance\b', r'(?:[Rr]enal|신장)\s*정리', '신장 청소율'),
    (r'\bexcreted unchanged\b', r'불변\s*약으로\s*배설', '미변화체로 배설'),
    (r'\b(?:dose|drug)\b.{0,50}\bexcreted unchanged\b', r'변경되지 않은 형태로 배설', '미변화체로 배설'),
    (r'\b(?:fraction|proportion) of the [\w -]{0,32}dose excreted unchanged\b',
     r'(?:복용량|투여량)의\s*일부분', '투여량의 분율'),
    (r'\bsecretory transporters?\b', r'비서\s*운송업자', '분비 수송체'),
    (r'\boral (?:doses?|dosing|administration)\b', r'구두\s*복용량', '경구 투여량'),
    (r'\boral (?:doses?|dosing|administration)\b', r'구두\s*(?:투약|투여)', '경구 투여'),
    (r'(?=.*\b(?:dose|drug|hepatic|renal|bolus|plasma)\b).*\btotal clearance\b',
     r'(?:총|전체)\s*정리(?=[가-힣\s.,=×]|$)', '총 청소율'),
    (r'\bqualifi(?:ed|cation)\b.{0,14}\b(?:PBPK\s+)?model\b', r'자격(?:이\s*(?:된|있는)|을\s*갖춘)', '검증된'),
    (r'\befflux\b', r'\befflux\b', '유출'),
    (r'\bpresystemic\s+(?:events|processes)\b', r'presystemic\s*(?:사건|이벤트|과정)', '전신 순환 전 과정'),
    (r'\bpositive electrospray ioni[sz]ation\b', r'양전자\s*분무\s*이온화', '양이온 전기분무 이온화'),
    (r'\badditive\b.{0,60}\berror models?\b', r'적분(?=\s*[,·]|(?:\s*오류|\s*오차))', '가산'),
    (r'\bpower functions?\b', r'전력\s*함수', '거듭제곱 함수'),
    (r'\bbolus\b', r'큰\s*알약', '일시 주입'),
    (r'\bloading dos(?:e|es|age|ages)\b', r'선적\s*(?:노출량|용량|복용량)', '부하 용량'),
    (r'\bmaintenance dos(?:e|es|ing|age|ages)\b', r'정비\s*(?:투약|투여|용량)', '유지 투여'),
    (r'\bconcentration[-\s]+time\b', r'집중\s*시간', '농도–시간'),
    (r'\bnormally distributed\b', r'일반적으로\s*분산\s*되지\s*않은', '정규분포를 따르지 않는'),
    (r'\bnormally distributed\b', r'일반적으로\s*분산\s*된', '정규분포를 따르는'),
    (r'\bcrude and adjusted models?\b', r'조잡하고\s*조정된\s*모델', '비보정 모형과 보정 모형'),
    (r'\b(?:multiple imputations?|chained equations|imputed datasets?|imputation model)\b',
     r'전치법|전치|전가', '대치'),
    (r'\bchained equations\b', r'사슬\s*식', '연쇄방정식'),
    (r'\brelative risks?\b', r'상대\s*위험\b', '상대위험'),
    (r'\b\d+(?:\.\d+)?\s*[-–]\s*\d+(?:\.\d+)?\s+folds?\b', r'폴드', '배'),
    (r'\bmissingness\b', r'실종', '결측'),
    (r'\bwait[- ]?list control\b', r'(?:wait[- ]?list|대기자|대기\s*목록)\s*(?:통제|제어)(?:\s*(?:그룹|군))?', '대기자 대조군'),
    (r'\b(?:trial|intervention)\b.{0,120}\bonline recruitment and delivery\b',
     r'온라인\s*모집\s*및\s*배송', '온라인 모집과 중재 제공'),
    (r'\bsedentary behavio[u]?r\b', r'앉아\s*있는\s*행동(?=\s*\()', '좌식 행동'),
    (r'\bHospital Anxiety and Depression Scale\b', r'병원\s*불안\s*(?:과|및|와)\s*(?:불경기|우울(?:증)?)\s*(?:가늠자|척도|규모)',
     '병원 불안·우울 척도'),
    (r'\bcontrol arm\b', r'통제\s*(?:반|그룹|암)(?=[은는이가을를과와에의]|\W|$)', '대조군'),
    (r'\bhuman support arm\b', r'(인간(?:적인)?|인적)\s*지원\s*단(?=[은는이가을를과와에의]|\W|$)', '인적 지원군'),
    (r'\b(?:randomi[sz]ed controlled trials?)\b', r'무작위(?:로)?\s*(?:한\s*)?통제(?:되는|된)?\s*예심', '무작위 대조시험'),

    (r'\bpooled logistic models?\b', r'합동\s*물류\s*모델', '통합 로지스틱 모형'),
    (r'\bcomplete case analys(?:is|es)\b', r'전체\s*사례\s*분석', '완전 사례 분석'),
    (r'\brobust standard errors?\b', r'강력한\s*표준\s*오류', '강건 표준오차'),
    (r'\bbolus maintenance dosing\b', r'(?:가장|모의)\s*되었습니다', '시뮬레이션했습니다'),
    (r'\bbolus maintenance dosing\b', r'식이\s*요법', '요법'),
)


def normalize_restored_indices(source, text):
    # SentencePiece sometimes spaces the braces out. Only restore notation
    # present verbatim in the source, never invent a missing index.
    if '_{' in source:
        def fix_index(m):
            clean = m[1] + '_{' + re.sub(r'\s+', '', m[2]) + '}'
            return clean if clean in source else m[0]
        text = re.sub(r'([A-Za-z][A-Za-z0-9]{0,15})\s*_\s*\{\s*([A-Za-z0-9_,·/ -]+)\s*\}', fix_index, text)
    return text


def normalize_paper_terms(source, text):
    text = signed_percentages(source, text)
    if '½' in source:
        text = re.sub(r'(?<=\bt)1⁄2', '½', text)
    if re.search(r'\bconcentration[- ]dependen(?:ce|cy)\b', source, re.I):
        text = re.sub(r'(?:집중|농축)\s*의존성', '농도 의존성', text)
    if re.search(r'\b(?:limits? of agreement)\b', source, re.I):
        text = re.sub(r'합의(?:의)?\s*(?:범위|한계)', '일치 한계', text)
    if re.search(r'\bnumerical solutions?\b', source, re.I):
        text = re.sub(r'(?:수치|숫자)\s*(?:용액|솔루션)', '수치해', text)
    if re.search(r'\b(?:weight at baseline|baseline (?:body )?weight)\b', source, re.I) and not re.search(r'weight(?:ed|ing)|weights\b', source, re.I):
        text = re.sub(r'(?:기준선|기저|베이스라인)(?:의|에서의)?\s*가중치', '기저 체중', text)
    # Preserve statistical precision as distinct from accuracy when there is
    # only one such contrast. Do not relabel a true accuracy estimate.
    if not re.search(r'\baccura(?:te|cy|tely)\b', source, re.I):
        if re.search(r'\bbias and precision\b', source, re.I):
            text = re.sub(r'((?:편향|비뚤림|편의|편견)(?:과| 및)\s*)정확[성도]', r'\1정밀도', text)
        if re.search(r'\bmost precise\b', source, re.I):
            text = re.sub(r'가장\s*정확한', '가장 정밀한', text)
    if re.search(r'\bminimum effective concentration\b', source, re.I):
        text = re.sub(r'(?<!최소 )(?<!최소)유효\s*농도(?=\s*\(MEC\))', '최소 유효농도', text)
    for original, mistranslated, corrected in SCIENTIFIC_TERM_CORRECTIONS:
        if re.search(original, source, re.I):
            text = re.sub(mistranslated, corrected, text)
    if re.search(r'\bgeneral anesthesia\b', source, re.I):
        text = re.sub(r'전신\s*(?:무감각|마취의)\s*밑에', '전신 마취하에', text)
    if recruitment := RECRUITMENT_CLAUSE.fullmatch(source):
        if re.search(r'\b(?:the )?department of .*head and neck surgery\b', recruitment['site'] or '', re.I):
            text = re.sub(r'이비인후과(?:의 부)?\s*(?:와|및|그리고|[-–])\s*두경부외과(?:의 부)?', '이비인후과·두경부외과', text)
        if ASA_RANGE.search(source):
            text = ASA_RANGE.sub(lambda m: f'ASA {m[1]}~{m[2]}등급'.translate(ROMAN_GRADE), text)
            text = re.sub(r'(ASA [IV~]+등급)(?:까지의|[을를]\s*가진)', r'\1의', text)
    if re.search(r'\badenotonsillectomy\b', source, re.I):
        text = re.sub(r'(편도·아데노이드 절제술)\s*를', r'\1을', text)
    # A retained abbreviation identifies the pressure even when MT omits the
    # modifier. Never relabel an explicitly opposite pressure.
    for english, abbreviation, korean in [('systolic', 'SBP', '수축기'), ('diastolic', 'DBP', '이완기')]:
        if re.search(rf'\b{english}\s+(?:BP|blood pressure)\s*\({abbreviation}\)', source, re.I):
            text = re.sub(rf'(?<!수축기 )(?<!이완기 )(?<!수축기)(?<!이완기)(?:혈압|BP)\s*\({abbreviation}\)',
                          f'{korean} 혈압({abbreviation})', text)
    for number in re.findall(r'\bFig(?:ure|\.)\s+(\d+)\b', source, re.I):
        if len(re.findall(rf'(?<![\w.]){number}(?!\w|\.\d)', source)) == 1:
            text = re.sub(rf'숫자\s+{number}(?![\dA-Za-z]|\.\d)(?:\.(?=에서))?',
                          f'그림 {number}', text, count=1)
    panels = figure_panels(source)
    if len(panels) == 1:
        (figure, panel), count = next(iter(panels.items()))
        if count == 1:
            label = rf'{re.escape(figure)}\s*{re.escape(panel)}'
            text = re.sub(rf'\(\s*숫자\s*({label})\s*\)', r'(그림 \1)', text, count=1, flags=re.I)
    if re.search(r'\bCovariates that improved model fit were retained\b', source, re.I):
        text = re.sub(r'개선된\s*모델\s*적합성은', '모델 적합도를 높인 공변량은', text)
        text = re.sub(r'향상\s*된\s*모델\s*fit를', '모델 적합도를 높인 공변량을', text, flags=re.I)
    if re.search(r'\bwhitening\b', source, re.I) and re.search(r'\b(?:partial|rotation|directions|strength)\b', source, re.I):
        text = text.replace('미백', '백색화')
    if re.search(r'\bsecond[- ]moments?\b', source, re.I):
        text = re.sub(r'(?:두\s*번째|2\s*차|이차)\s*순간', '2차 모멘트', text)
        if re.search(r'\buncent(?:ered|red)\s+second[- ]moments?\b', source, re.I):
            text = re.sub(r'중심이\s*없는(?=\s*2차 모멘트)', '중심화하지 않은', text)
    suffixes = STRAIN_SUFFIX.findall(source)
    suffix_counts = Counter(identifier for identifier, _ in suffixes)
    for identifier, marker in suffixes:
        # Restore a missing glyph only at its unique, matching source ID.
        if suffix_counts[identifier] != 1:
            continue
        text = re.sub(rf'(?<![A-Za-z0-9_]){re.escape(identifier)}\s*⁇', f'{identifier} {marker}', text, count=1)
    # The biological sense must come from the source. Do not reinterpret a
    # real leukocyte mention or alter a requested English phrase.
    if re.search(r'\bvacuol(?:es?|ar)\b', source, re.I) and not re.search(r'\bleu[ck]ocytes?\b|\bwhite blood cells?\b', source, re.I):
        text = re.sub(r'(?:백혈구|공극|진공)\s*(?=(?:분열|파편화|단편화|격리|형태|조직|관련|기능|막|구조))', '액포 ', text)
        if re.search(r'\b(?:vacuolar fragmentation|fragmented vacuoles)\b', source, re.I):
            text = re.sub(r'액포\s*(?:분열|파편화)', '액포 단편화', text)
            text = re.sub(r'액포 단편화(이|은|을|과|으로)(?![가-힣])', lambda m:
                          '액포 단편화' + {'이': '가', '은': '는', '을': '를', '과': '와', '으로': '로'}[m[1]], text)
    if re.search(r'\bpromoters?\b', source, re.I) and re.search(
            r'\b(?:genes?|genomes?|regulatory|expression|plasmids?|replacement|engineering|constitutive)\b', source, re.I):
        text = re.sub(r'발기인|발기(?=\s*(?:교체|대체|삽입|공학|변형|강도))', '프로모터', text)
    if re.search(r'\blibrar(?:y|ies)\b', source, re.I) and re.search(
            r'\b(?:promoters?|variants?|plasmids?|knockouts?|screen(?:ed|ing)?|sequencing|combinatorial)\b', source, re.I):
        text = text.replace('도서관', '라이브러리')
    if re.search(r'\bparental strain\b', source, re.I):
        text = re.sub(r'부모(?:의)?\s*(?:균주|변형|스트레인)', '모균주', text)
    if re.search(r'\bone[-‐‑ ]pot\b', source, re.I):
        text = re.sub(r'(?<!\d)(?:1|한|하나의|원)\s*[-‐‑]?\s*(?:남비|냄비|포트)', '단일 반응', text)
    if re.search(r'\bgolden gate assembly\b', source, re.I):
        text = re.sub(r'(?:황금\s*문|골든\s*게이트)\s*(?:집합|어셈블리|조립)', '골든 게이트 조립', text)
    if re.search(r'\bnanopore sequencing\b', source, re.I):
        text = re.sub(r'(?:Nanopore|나노\s*포어)\s*(?:연속|시퀀싱|서열 분석)', '나노포어 시퀀싱', text, flags=re.I)
    fraction = FLOW_FRACTION.fullmatch(source)
    if fraction:
        flow = fraction[2].lower()
        label = flow if re.search(re.escape(flow), text, re.I) else {
            'plasma flow': '혈장 유량', 'blood flow': '혈류량', 'lymphatic flow': '림프 유량',
        }[flow]
        return f'이는 {label}의 {fraction[1]}입니다{fraction[3] or ""}{fraction[4]}'
    definition = GREEK_DEFINITION.match(source)
    if definition:
        text = re.sub(r'^((?:그리고\s*)?)[α-ω](?=\s*[은는이가])',
                      lambda match: match[1] + definition[1], text)
    carotene = CAROTENE_SOURCE.findall(source)
    if carotene:
        prefixes = set(carotene)
        aliases = {'알파': 'α', '베타': 'β', 'alpha': 'α', 'beta': 'β'}
        candidates = list(CAROTENE_TARGET.finditer(text))
        if len(prefixes) == 1 and len(candidates) == len(carotene):
            prefix = carotene[0]
            text = CAROTENE_TARGET.sub(lambda match: f'{prefix}-' +
                ('carotene' if match['name'].lower() == 'carotene' else '카로틴'), text)
        else:
            text = CAROTENE_TARGET.sub(lambda match: (
                aliases.get(match[1].lower(), match[1]) + '-' +
                ('carotene' if match['name'].lower() == 'carotene' else '카로틴')
            ) if match[1] else match[0], text)
    text = re.sub(r"\b(Figures?|Tables?|Equations?|Fig\.|Eq\.)\s+(?=\d)", lambda label:
                  '그림 ' if label[1].startswith('Fig') else '표 ' if label[1].startswith('Table') else '식 ', text)
    if re.search(r'\bprofile likelihood\b', source, re.I):
        text = re.sub(r'프로(?:파일|필)\s*(?:가능성|라이클리후드|우도)', '프로파일 우도', text)
        text = re.sub(r'우도(은|이|을|과|으로)', lambda match:
                      '우도' + {'은': '는', '이': '가', '을': '를', '과': '와', '으로': '로'}[match[1]], text)
    if re.search(r'\blikelihoods?\s+for\s+(?:these|the)\s+parameter\s+(?:values|combinations)\b', source, re.I):
        text = re.sub(r'가능성(은|이|을|과|으로)?', lambda match: '우도' +
                      {'은': '는', '이': '가', '을': '를', '과': '와', '으로': '로', None: ''}[match[1]], text)
    if re.search(r'\bstatistical significance\b', source, re.I):
        text = re.sub(r'통계적(?:인)?\s+(?:중요성|중대성)', '통계적 유의성', text)
    if re.search(r'\bdifferences? between two means\b', source, re.I):
        text = re.sub(r'두\s*(?:가지\s*)?수단의\s*차이(?:점)?', '두 평균의 차이', text)
        text = text.replace('차이은', '차이는').replace('차이을', '차이를')
    if re.search(r'\bunpaired data\b', source, re.I):
        text = re.sub(r'페어링되지\s*않은\s*데이터', '짝지어지지 않은 자료', text)
    if re.search(r'\bindices\s+\d+\s+and\s+\d+\s+in\b', source, re.I) and FORMULA_LITERAL.search(source):
        sequence = r'(?:지수|인덱스|첨자)\s+(\d+\s*(?:및|와|과)\s*\d+)\s+in\s+('
        notation = r'[A-Za-z]+_\{\w+\}\s*(?:및|와|과)\s*[A-Za-z]+_\{\w+\})[은는]?'
        text = re.sub(sequence + notation, r'\2의 첨자 \1는', text)
        text = re.sub(r'\b(?:지수|인덱스)(?=\s+\d)', '첨자', text)
    if re.search(r'\bpseudo[ -]?code\b', source, re.I):
        text = re.sub(r'가짜\s*코드|의사\s+코드', '의사코드', text)
    if re.search(r'\bJacobian matrices?\b', source, re.I):
        text = re.sub(r'\bJacobian\s*행렬|자코비\s*행렬', '야코비 행렬', text, flags=re.I)
    if re.search(r'\bquantiles?\b', source, re.I):
        text = re.sub(r'(?<![A-Za-z])quantiles?(?![A-Za-z])|퀀타일|콴타일|양자|분량값', '분위수', text, flags=re.I)
    if re.search(r'\bkinetic parameters?\b', source, re.I):
        text = re.sub(r'운동\s*매개\s*변수', '동역학 매개변수', text)
    replicate = REPLICATE_PHRASE.search(source)
    if replicate:
        label = replicate[1].lower()
        text = re.sub(rf'\b(?:in\s+)?{label}\b\s*(?:에서|으로|로)', f'{REPLICATES[label]}회 반복하여', text, flags=re.I)
    if CLINICAL_PHASE.search(source):
        text = ROMAN_TRIAL_STAGE.sub(lambda match: f'제{ROMAN_PHASES[match[1].upper()]}상 {match[2]}', text)
    if 'open-label' in source.lower() and 'clinical trial' in source.lower():
        text = re.sub(r'열려\s*있(?:는)?\s*상표|열린\s*상표|개방형\s*라벨', '공개', text)
    if source.lower().endswith((' was', ' were')):
        text = re.sub(r'([은는이])\s+이었습니다$', r'\1', text)
    if re.search(r'\bmetformin\b', source, re.I):
        text = re.sub(r'(?<![A-Za-z])metformin(?![A-Za-z])', '메트포르민', text, flags=re.I)
        text = text.replace('메트포르민는', '메트포르민은')
    if re.search(r'\bpravastatin\b', source, re.I):
        text = re.sub(r'\bpravastatin\b', '프라바스타틴', text, flags=re.I)
    if re.search(r'\bclearances?\b', source, re.I):
        text = re.sub(r'\b(?:renal|kidney) clearance\b', '신장 청소율', text, flags=re.I)
        text = re.sub(r'\b(?:hepatic )?uptake clearance\b', '흡수 청소율', text, flags=re.I)
        text = re.sub(r'(?:신장|신장\s*기능)\s*(?:클리어런스|정리|통관)', '신장 청소율', text)
        if re.search(r'\b(?:drugs?|renal|hepatic|total|caffeine|pharmacokinetics?)\b', source, re.I) and not re.search(
                r'\b(?:regulatory|customs|approval|approved|market(?:ing)?)\b', source, re.I):
            text = text.replace('통관', '청소율')
            text = re.sub(r'((?:약물|카페인)의\s*)(?:허가|정리)(?=[은는이가을를의에\s.,)]|$)', r'\1청소율', text)
        text = text.replace('클리어런스', '청소율')
        text = re.sub(r'청소율(를|는|가|와)', lambda match: '청소율' +
                      {'를': '을', '는': '은', '가': '이', '와': '과'}[match[1]], text)
    if re.search(r'\bAUC\b', source) and re.search(r'\bplasma\b', source, re.I):
        text = text.replace('플라즈마', '혈장')
    if re.search(r'\buptake\b', source, re.I) and re.search(r'\btransporters?\b', source, re.I):
        text = re.sub(r'통풍관(?:\s*(?:운송업자|운송자|수송체))?', '흡수 수송체', text)
    if re.search(r'\bextravasation\b', source, re.I) and re.search(r'\bprotein therapeutics\b', source, re.I):
        text = re.sub(r'외화(?=[은는이가을를의\s.,)]|$)', '혈관외 이동', text)
    if re.search(r'\bsinusoidal efflux\b', source, re.I):
        text = re.sub(r'정현파\s*(?:efflux|유출)', '동양혈관 유출', text, flags=re.I)
    if re.search(r'\bintrinsic sequestration\b', source, re.I):
        text = text.replace('본질적인 격리', '고유 격리')
    if re.search(r'\bpositive charge\b', source, re.I):
        text = re.sub(r'(?:긍정(?:적인)?\s*책임|포지티브\s*전하|긍정적인\s*전하)', '양전하', text)
        text = re.sub(r'양전하[를을]\s*나릅니다', '양전하를 띤다', text)
    if re.search(r'\bSun Pharma\b', source, re.I):
        text = re.sub(r'(?:일요일\s*(?:Pharma|파마|제약)|선 파마|썬 파마)', 'Sun Pharma', text, flags=re.I)
    if re.search(r'\bgeneric\b', source, re.I):
        text = re.sub(r'일반적인(?=\s*(?:독소루비신|리포솜|의약품|제품|약물))', '제네릭', text)
    if re.search(r'\b(?:pharmacokinetics?|pharmacokinetic)\b', source, re.I) and not re.search(r'\bpharmacodynamic', source, re.I):
        text = re.sub(r'약물\s*동력학|약력학|(?<![A-Za-z])pharmacokinetics?(?![A-Za-z])', '약동학', text, flags=re.I)
    if re.search(r'\bliposomal\b', source, re.I):
        text = re.sub(r'(?<![A-Za-z])nonliposomal(?![A-Za-z])', '비리포솜', text, flags=re.I)
        text = re.sub(r'(?<![A-Za-z])liposomal(?![A-Za-z])|리포좀', '리포솜', text, flags=re.I)
        text = text.replace('리포솜와', '리포솜과')
    if re.search(r'\brats?\b', source, re.I) and not re.search(r'\b(?:mice|mouse)\b', source, re.I):
        text = re.sub(r'생쥐|마우스', '랫드', text)
    if re.search(r'\bPEG(?:ylated)?\b', source, re.I):
        text = re.sub(r'페길레이티드|페길화|PEG화된', 'PEG화', text, flags=re.I)
    if re.search(r'\bbioequivalence\b', source, re.I):
        text = re.sub(r'(?<![A-Za-z])bioequivalence(?![A-Za-z])', '생물학적 동등성', text, flags=re.I)
    if re.search(r'\bnanoformulations?\b', source, re.I):
        text = re.sub(r'(?<![A-Za-z])nanoformulations?(?![A-Za-z])', '나노제형', text, flags=re.I)
    if re.search(r'\bnanoparticles?\b', source, re.I):
        text = re.sub(r'(?<![A-Za-z])nanoparticles?(?![A-Za-z])', '나노입자', text, flags=re.I)
    if re.search(r'\bnanocarriers?\b', source, re.I):
        text = re.sub(r'(?<![A-Za-z])nanocarriers?(?![A-Za-z])|나노\s*캐리어', '나노운반체', text, flags=re.I)
    if re.search(r'\bliposome uptake\b', source, re.I):
        text = re.sub(r'(?:liposomes?|리포솜)\s*통풍관', '리포솜 흡수', text, flags=re.I)
    if re.search(r'\bsaturation mechanisms?\b', source, re.I):
        text = text.replace('포화 기계장치', '포화 기전')
    if re.search(r'\bnanomedicines?\b', source, re.I):
        text = re.sub(r'(?<![A-Za-z])nanomedicines?(?![A-Za-z])', '나노의약품', text, flags=re.I)
    before = re.search(r'\bbefore (\d+) min of administration\b', source, re.I)
    if before:
        text = re.sub(rf'{before[1]}\s*(?:분|min)\s*(?:의\s*)?투여\s*전|(?:투여|행정)(?:의)?\s*{before[1]}\s*(?:분|min)\s*(?:의\s*)?앞에',
                      f'투여 후 {before[1]}분 이내', text)
    after = re.search(r'\bafter (\d+) h of administration\b', source, re.I)
    if after:
        text = re.sub(rf'{after[1]}\s*(?:시간|h)\s*(?:의\s*)?투여\s*후|(?:투여|행정)(?:의)?\s*{after[1]}\s*(?:시간|h)\s*후에?',
                      f'투여 {after[1]}시간 후', text)
    if re.search(r'\btime to maximum concentration\b', source, re.I):
        text = re.sub(r'최대\s*농도\s*(\([^()]*\))?\s*(?:에|의)\s*시간', r'최대 농도 도달 시간 \1', text)
    if re.search(r'\bdoxorubicin\b', source, re.I):
        text = re.sub(r'(?:프리|자유로운|자유|free)\s+(?:독소루비신|doxorubicin)', '유리 독소루비신', text, flags=re.I)
        text = re.sub(r'(?<![A-Za-z])doxorubicin(?![A-Za-z])|도카르시브린', '독소루비신', text, flags=re.I)
        text = text.replace('독소루비신를', '독소루비신을')
        if re.search(r'\bdoxorubicin solution\b', source, re.I):
            text = text.replace('독소루비신 해결책', '독소루비신 용액')
    if re.search(r'\bpharmacokinetic properties\b', source, re.I):
        text = re.sub(r'(?:pharmacokinetic|약동학)\s*재산', '약동학적 특성', text, flags=re.I)
    if re.search(r'\bmononuclear phagocyt(?:e|ic) system\b', source, re.I):
        text = re.sub(r'단핵\s*(?:(?:phagocyt(?:e|ic)|식세포|포가시적)\s*시스템)', '단핵 식세포계', text, flags=re.I)
    if re.search(r'\bin vivo tissue concentrations?\b', source, re.I):
        text = re.sub(r'생체\s*조직\s*농도', '생체 내 조직 농도', text)
    decline = re.search(r'\bafter (\d+(?:\.\d+)?)\s*h(?:ours?)?\s+starts? to decrease\b', source, re.I)
    if decline:
        text = re.sub(rf'(?<![\d.]){re.escape(decline[1])}\s*(?:h|시간)[이가]\s*감소하기 시작',
                      f'{decline[1]}시간 이후 감소하기 시작', text)
    if re.search(r'\b(?:dose|dosing|administer(?:ed|ing)?|administration)\b', source, re.I):
        text = re.sub(r'약물의\s*행정|행정', '투여', text)
    if re.search(r'\bplasma protein binding\b', source, re.I):
        text = re.sub(r'(?:플라스마|플라즈마|혈장)\s*단백질\s*(?:의무적인|바인딩|결합)\s*(?:비율|률)', '혈장 단백질 결합률', text)
    if re.search(r'\b(?:systemic|hepatic|renal) clearance\b', source, re.I):
        clearance = r'(?:조직적인|조직적|시스템적|전신)\s*정리'
        for old, new in (('는', '은'), ('가', '이'), ('를', '을'), ('', '')):
            text = re.sub(clearance + old, '전신 청소율' + new, text)
        text = re.sub(r'간과\s*신장\s*정리', '간 청소율과 신장 청소율', text)
    if re.search(r'\breticuloendothelial system\b', source, re.I):
        text = re.sub(r'\breticuloendothelial\s*(?:system|시스템)|망상\s*내피\s*(?:계|시스템)', '망상내피계', text, flags=re.I)
    if re.search(r'\b(?:drug release|release (?:kinetics|profile|rate)|released (?:drug|fraction|DXR))\b', source, re.I):
        text = text.replace('릴리스된', '방출된').replace('릴리스', '방출')
    if re.search(r'\bfirst[- ]in[- ](?:man|men|human)\b', source, re.I):
        text = re.sub(r'첫\s*번째에서\s*남자|첫\s*번째\s*(?:인간|사람|남성|남자)', '최초 인간 대상', text)
    if re.search(r'\bsimulat(?:ion|ions|ed|ing)\b', source, re.I):
        text = re.sub(r'(첫\s*번째|두\s*번째|세\s*번째)\s*가장', r'\1 시뮬레이션', text)
        text = re.sub(r'(?:범위에서|범위로)\s*가장되', '범위에서 모의실험하였', text)
    if re.search(r'\bkeywords\b.*\bdistribution\b.*\bpharmacokinetics\b', source, re.I):
        text = text.replace('유통', '분포').replace('약력학', '약동학')
    return text


def normalize_title(source, text):
    text = normalize_paper_terms(source, text).rstrip('.')
    if re.search(r'\bsoft nanoparticulate formulations?\b', source, re.I):
        text = re.sub(r'(?:연약한|부드러운|소프트|연한)\s*(?:nanoparticlelate|nanoparticulate|나노입자(?:성|상)?|나노입자형)\s*(?:정립|제형|형성|제제)',
                      '연성 나노입자 제형', text, flags=re.I)
    if re.search(r'\bchemotherapeutics\b', source, re.I):
        text = re.sub(r'화학요법학|화학\s*요법\s*약제|화학\s*치료제|chemotherapeutics', '항암제', text, flags=re.I)
    if re.search(r'\bpharmacokinetic behavio[u]?rs?\b', source, re.I):
        text = re.sub(r'(약동학|약물동태학)\s*(?:행동|동작)', '약동학적 거동', text)
    if re.search(r'\brevisited\b', source, re.I):
        text = re.sub(r'\s*재방문', ' 재검토', text)
    if re.search(r'\breverse[- ]engineer\b', source, re.I):
        text = re.sub(r'리버스\s*엔지니어링하기', '역추정하기', text)
    if re.search(r'\bnomes de lugar\b.*\bconfim\b', source, re.I):
        text = re.sub(r'(?<![A-Za-z])confim(?![A-Za-z])', '경계(Confim)', text, flags=re.I)
    if re.search(r'\bphysiologically[- ]based\b', source, re.I):
        text = re.sub(r'\bPhysiologically\s*(?:근거한|기반으로 한)|생리\s*학적으로\s*(?:근거한|기반한)', '생리학적 기반', text, flags=re.I)
    if re.search(r'\bdisposition\b', source, re.I):
        text = re.sub(r'기질|\b처분\b', '체내 거동', text)
        text = text.replace('처분의', '체내 거동의')
    if re.search(r'\bdesign-conversed\b', source, re.I):
        text = re.sub(r'설계\s*(?:하\s*)?(?:대화된|전환된|변환된)|설계하\s*대화된', 'Design-Conversed', text, flags=re.I)
    if re.search(r'\bnanosimilars?\b', source, re.I):
        text = re.sub(r'(?<![A-Za-z])Nanosimilars?(?![A-Za-z])|나노시밀라', '나노시밀러', text, flags=re.I)
    if re.search(r'\bamphotericin b\b', source, re.I):
        text = re.sub(r'(?<![A-Za-z])Amphotericin\s+B(?![A-Za-z])', '암포테리신 B', text, flags=re.I)
    if re.search(r'\bfibrosarcoma-bearing\b', source, re.I):
        text = re.sub(r'(?:합성\s*)?섬유소(?:상동맥)?\s*(?:결합|베어링)', '동계 섬유육종을 이식한', text)
    text = re.sub(r'성(?:과|능)\s*안전(?:한)?\s*공간', '성능 안전 범위', text)
    text = text.replace('범위을', '범위를').replace('의 예측을 위한', ' 예측을 위한')
    text = re.sub(r'을\s+사용\s*하\s*여', '을 이용한', text)
    text = text.replace('임상 성능의 예측', '임상 성능 예측')
    if re.search(r'\bnexus\b', source, re.I):
        text = text.replace('넥서스 이해', '연관성 이해')
    text = re.sub(r'(설치|설정|확립|수립)(?:하였|했|합|한|하겠)(?:습니다|니다|다)$', '규명', text)
    text = re.sub(r'(예측|비교|평가|분석|확인|규명|설명|개발|제안|검증)(?:하였|했|합|한|하겠)(?:습니다|니다|다)$', r'\1', text)
    if re.search(r'\bstrategy\s+establishes\b', source, re.I):
        text = re.sub(r'^(.+?전략)은\s+(.+?)를\s+규명$', r'\1을 이용한 \2 규명', text)
    for name in re.findall(r'\b([A-Za-z][A-Za-z0-9-]*)®', source):
        text = re.sub(rf'(?<![A-Za-z0-9]){re.escape(name)}(?![A-Za-z0-9®]|\s*®)', f'{name}®', text, flags=re.I)
    return text


def restore_experimental_context(source, text):
    for pattern, marker, label in CONTEXT_MARKERS:
        copied = re.compile(rf'(?<![A-Za-z0-9]){marker}(?![A-Za-z0-9])', re.I)
        if len(copied.findall(text)) != len(pattern.findall(source)):
            return None
        if '가' <= label[-1] <= '힣' and (ord(label[-1]) - ord('가')) % 28 == 0:
            particles = {'은': '는', '이': '가', '을': '를', '과': '와', '으로': '로'}
            with_particle = re.compile(copied.pattern + r'\s*(으로|은|이|을|과)(?![가-힣])', re.I)
            text = with_particle.sub(lambda m: label + particles[m[1]], text)
        text = copied.sub(label, text)
    return text.replace('체외-생체 내', '체외–생체 내')


def draft_sentence(text, translation, reason):
    result = {'text': text, 'translation': translation, 'reason': reason}
    if translation is None and reason in {'number_changed', 'identifier_changed', 'notation_changed',
                                         'quantity_or_unit_changed', 'dose_route_changed_or_unclear'}:
        retry_text, literals = protect_literals(written_durations(text))
        if literals:
            result.update(retryText=retry_text, literals=literals)
    return result


@lru_cache(maxsize=1)
def model():
    # Read through Python so the tokenizer also works in non-ASCII Windows paths.
    source = sentencepiece.SentencePieceProcessor(model_proto=(MODEL / PROFILE['sourceTokenizer']).read_bytes())
    target = sentencepiece.SentencePieceProcessor(model_proto=(MODEL / PROFILE['targetTokenizer']).read_bytes())
    threads = max(1, min(8, (os.cpu_count() or 2) - 2))
    options = dict(device='cpu', compute_type='int8', intra_threads=threads)
    if os.environ.get('PAPERDECK_WORKER_EDITION') == 'medical':
        from model_delta import translator
        engine = translator(MODEL, MODEL / 'r20-medical.pdelta',
                            '37cd1284dd2462aaff8e3ac92dffbef45952f3e094493371370920db508e3e99',
                            **options)
    else:
        engine = ctranslate2.Translator(str(MODEL), **options)
    return source, target, engine


TERM_ALIASES = {
    'encapsulated doxorubicin': r'(?:캡슐화(?:\s*(?:된|한))?|캡슐에\s*넣어진|포집(?:\s*된)?|봉입(?:\s*된)?)\s*(?:독소루비신|doxorubicin)',
    'free doxorubicin': r'(?:유리|자유로운|자유|비캡슐화(?:된)?)\s*(?:독소루비신|doxorubicin)',
    'plasma flow': r'(?:플라스마|플라즈마|혈장)\s*(?:흐름|혈류량|유량|교류)',
    'lymphatic flow': r'(?:림프|임파)(?:액)?\s*(?:흐름|유량)',
    'lymphatic reflection coefficient': r'(?:림프|임파)(?:액)?\s*반사\s*계수',
    'membrane permeability coefficient': r'막\s*(?:침투성|투과성|투과)\s*계수',
    'maximum likelihood estimation': r'최대\s*(?:우도|가능성)\s*추정',
    'profile likelihood': r'프로파일\s*(?:우도|가능성)',
    'sensitivity analysis': r'(?:민감도|감도)\s*분석',
    'confidence interval': r'신뢰\s*구간',
    'glomerular filtration rate': r'사구체\s*여과\s*(?:속도|율)',
    'plasma protein binding': r'혈장\s*단백질\s*결합(?![률율])',
    'tissue-to-plasma partition coefficient': r'조직\s*(?:(?:대|에서|에|및)\s*)?(?:혈장|플라스마|플라즈마)\s*(?:분배|분할|파티션)\s*계수',
    'concentration-time profile': r'농도\s*[-‐‑–]?\s*시간\s*(?:프로파일|곡선)',
    'area under the curve': r'곡선\s*(?:아래|하)\s*면적',
}


def preserve_aliases(text, original_terms, matcher):
    if not text:
        return text
    candidate = text
    for term, count in original_terms.items():
        present = len(re.findall(re.escape(term), candidate))
        if present >= count:
            continue
        key = re.sub(r'[‐‑–]', '-', term.casefold())
        alias = TERM_ALIASES.get(key)
        if alias and len(re.findall(alias, candidate)) == count - present:
            candidate = re.sub(alias, lambda _: term, candidate)
    return candidate if not Counter(matcher.findall(candidate)) - original_terms else text


@lru_cache(maxsize=256)
def agreed_korean_reading(term):
    """Two local noun-phrase inputs must corroborate a Hangul-only reading."""
    source,target,engine=model()
    def tokens(s):
        if PROFILE['encoderVocabulary']=='target-id':
            return [target.id_to_piece(i) for i in source.encode(model_input(s))]+['</s>']
        return source.encode(s,out_type=str)+['</s>']
    def gloss(h):
        value=re.sub(r'(?:입니다)?[.]?$','',target.decode(h).strip()).strip()
        return value.replace(' ','') if re.fullmatch('[가-힣 ]+',value) else ''
    first,space,rest=term.partition(' ')
    framed_term=(first.lower() if first.istitle() and rest.islower() else first)+space+rest
    bare,framed=engine.translate_batch([tokens(term),tokens('The '+framed_term+'.')],beam_size=4,num_hypotheses=2,max_decoding_length=36)
    a=[gloss(h) for h in bare.hypotheses];b=[gloss(h) for h in framed.hypotheses]
    if a and b and 3<=len(a[0])<=24 and (a[0]==b[0] or len(set(a))==1 and a[0] in b):return a[0]
    return ''


def translate(blocks, include_drafts=False, keep_terms=(), terminology=None, retry_drafts=False):
    started_at = perf_counter()
    requested = blocks
    policy = Terminology(keep_terms, terminology, blocks) if terminology is not None else None

    def finish(output):
        if policy:
            output['terminology'] = policy.stats(requested, output['translations'])
            output['terminology']['elapsedMs'] = round((perf_counter() - started_at) * 1000, 2)
        return output

    unreadable = [block['id'] for block in blocks if UNREADABLE_SOURCE.search(block['text'])]
    issues = [{'id': block_id, 'reason': 'unreadable_source'} for block_id in unreadable]
    if unreadable:
        unreadable_ids = set(unreadable)
        blocks = [block for block in blocks if block['id'] not in unreadable_ids]
    if not blocks:
        return finish({'translations': [], 'partial': [], 'skipped': unreadable, 'unreadable': unreadable, 'issues': issues})

    matcher = policy or compile_terms(keep_terms)
    best_effort = {}

    def spellings(value):
        if policy:
            return Counter(spelling for _, spelling in policy.targets(value))
        return Counter(matcher.findall(value)) if matcher else Counter()

    def exact_term(value):
        if policy:return policy.exact_fragment(value)
        return value if matcher and matcher.fullmatch(value) else None

    def run(parts, titles=(), strict=(), alternatives=False, protect_context=False, protect_numbers=False, enforce_terms=False,
            literal_marker='PXQ', extended=False, protect_names=False, copy_facts=True, terms_only=False):
        if not parts:
            return [], []
        source, target, engine = model()
        inputs, indexes = [], []
        literals, deferred, bound = {}, {}, {}
        condition_names = {}
        results = [None] * len(parts)
        reasons = ['input_too_long'] * len(parts)
        for index, part in enumerate(parts):
            if KOREAN:
                selected=spellings(part) if matcher else None
                prepared=(measurement_anchors.cohort_summary.complete_groups(part) if not selected else None)
                prepared=prepared or measurement_anchors.frame_translation(part,exact_term if selected else None)
                if prepared and rejection_reason(part,prepared,index in strict,matcher) is None:
                    # A request to restore a term must never replace verified site/statistic
                    # pairs with an unrelated decoding. Keep the intact sentence and its
                    # missing-term notice if the requested spelling cannot be placed.
                    if enforce_terms and selected and not terms_satisfied(part,prepared):
                        reasons[index]='term_not_preserved'
                        continue
                    results[index],reasons[index]=prepared,None
                    continue
            # The converted shared vocabulary stores target labels. Use the
            # source token ID to look up each corresponding encoder input.
            plain = part
            if KOREAN and index in titles:
                plain = title_input(part)
            else:
                plain = LIST_PREFIX.sub('', part)
                if KOREAN:
                    plain = LEADING_LABEL.sub('', plain)
            if KOREAN:
                if enforce_terms:
                    product = verbal_product_input(plain)
                    # A user term can include the verb or an article removed
                    # by the rewrite. Preserve those matches first.
                    if product != plain and spellings(plain) == spellings(product):
                        plain = product
                plain = written_durations(expand_order_magnitudes(plain))
                plain = INTENSITY.sub('moderate to vigorous physical activity', plain)
                plain = AVERAGE_ACTIVITY.sub(r'spend an average of \1 doing \2', plain)
                plain = re.sub(r'\bby its inverse,\s+(PXM\d{4})(?=[.,;]|$)',
                               r'by \1, the inverse factor', plain)
            if protect_context:
                for pattern, marker, _ in CONTEXT_MARKERS:
                    plain = pattern.sub(marker, plain)
            if KOREAN and copy_facts and (protect_numbers or enforce_terms or measurement_anchors.cohort_summary.lists(plain) or not measurement_anchors.cohort_source(plain)):
                anchored, ss = measurement_anchors.mask(plain,matcher)
                if ss:
                    plain, bound[index] = anchored, ss
            if protect_numbers or enforce_terms or protect_names:
                if enforce_terms and policy:
                    plain, literals[index], deferred[index] = policy.mask(plain, terms_only=terms_only)
                elif protect_names:
                    names = [word for word in re.findall(r'\b[^\W\d_]+\b', plain)
                             if word.istitle() and not word.isascii() and source.unk_id() in source.encode(word)]
                    plain, literals[index] = protect_literals(plain, compile_terms(names))
                else:
                    plain, literals[index] = protect_literals(plain, matcher if enforce_terms else None)
                plain = re.sub(r'(?<=[A-Za-z0-9])(?=PXQ\d{4})|(?<=PXQ\d{4})(?=[A-Za-z0-9])', ' ', plain)
                if literal_marker != 'PXQ':
                    plain = re.sub(r'\bPXQ(?=\d{4}\b)', literal_marker, plain)
            if KOREAN:
                plain = study_arm_names(plain, part)
                # Keep the population adjunct beside its treatment, not beside
                # the name of the last specimen or assay in the comparison.
                patients = re.fullmatch(
                    r'([^,;]+?\bcompared (?:with|to) [\w-]+) in those receiving ([A-Z][A-Z0-9-]{1,12})([,.;].*)',
                    plain)
                if patients and re.search(r'\b(?:exposure|concentrations?|levels?|AUC)\b', part, re.I):
                    plain = 'In participants receiving ' + patients[2] + ', ' + patients[1] + patients[3]
                plain = re.sub(r'\bin participants receiving ([A-Z][A-Z0-9-]+) versus ([A-Z][A-Z0-9-]+)(?=[,.])',
                               r'in the \1 group than in the \2 group', plain) if re.search(
                                   r'\b(?:higher|lower|greater|smaller)\b', plain) else plain
                if ARM_EXPOSURE.search(part) and 'arms and matrices' in part.lower() and 'groups and matrices' in plain.lower():
                    plain = re.sub(r'\bboth groups and matrices\b', 'both treatment groups and sample types', plain, flags=re.I)
                plain = re.sub(r'\b(was|were) comparable (in|for|between|across)\b', r'\1 similar \2', plain, flags=re.I)
                condition = INHIBITOR_CONDITIONS.search(part)
                if condition and condition[0] in plain:
                    plain = plain.replace(condition[0], 'under VCT905', 1)
                    condition_names[index] = condition['name']
                plain = re.sub(r'\b(primary|secondary) outcome data were available for\b',
                               r'The researchers had \1 outcome data from', plain, flags=re.I)
            if PROFILE['encoderVocabulary'] == 'target-id':
                tokens = [target.id_to_piece(token) for token in source.encode(model_input(plain))]
            else:
                tokens = source.encode(normalized_pdf_words(plain), out_type=str)
            if len(tokens) <= (240 if extended else 180):
                inputs.append(tokens + ['</s>'])
                indexes.append(index)
        if not inputs:
            return results, reasons
        beam = 6 if extended else 4 if alternatives else 2
        output_limit = 240 if extended else 180
        outputs = engine.translate_batch(inputs, beam_size=beam, num_hypotheses=beam if alternatives else 1,
                                         max_batch_size=64, max_decoding_length=output_limit)
        for index, output in zip(indexes, outputs, strict=True):
            part = parts[index]
            heading = LEADING_LABEL.match(part) if KOREAN and index not in titles else None
            prefix = LIST_PREFIX.match(part) if not KOREAN or index not in titles else None
            for tokens in output.hypotheses:
                text = target.decode(tokens).strip()
                if protect_numbers or enforce_terms or protect_names:
                    if literal_marker != 'PXQ':
                        text = re.sub(rf'(?<![A-Za-z0-9]){literal_marker}(?=\d{{4}}(?![A-Za-z0-9]))', 'PXQ', text, flags=re.I)
                    text = restore_literals(text, literals[index], deferred.get(index, ()))
                    if text is None:
                        reasons[index] = 'literal_changed'
                        continue
                if protect_context:
                    text = restore_experimental_context(part, text)
                    if text is None:
                        reasons[index] = 'experimental_context_changed'
                        continue
                if KOREAN and index in titles:
                    text = normalize_title(part, text)
                    if re.search(r'\bdoxorubicin\b', part, re.I):
                        text = re.sub(r'캡슐화(?:되고|된)?\s*(?:및|와|과)?\s*(?:자유로이|자유로운|자유|프리|유리)\s*독소루비신',
                                      '캡슐화 독소루비신과 유리 독소루비신', text)
                    text = text.replace('농도 시간 프로파일', '농도–시간 프로파일')
                elif KOREAN:
                    text = normalize_paper_terms(part, text)
                    if index in condition_names:
                        if len(INHIBITOR_MARKER.findall(text)) != 1:
                            reasons[index] = 'scientific_context_missing'
                            continue
                        name = condition_names[index]
                        text = re.sub(INHIBITOR_MARKER.pattern + r'\s*(?:에서|하에서|하에|조건에서|의 조건에서)?',
                                      lambda _: f'{name} 억제제가 있는 조건과 없는 조건에서 ', text,
                                      count=1, flags=re.I).strip()
                if deferred.get(index):
                    # General Korean term normalization must not overwrite the glossary's spelling.
                    text = restore_markers(text, deferred[index])
                    if text is None:
                        reasons[index] = 'literal_changed'
                        continue
                if index in bound:
                    text = measurement_anchors.restore(text, bound[index])
                    if text is None:
                        reasons[index] = 'scientific_binding_changed'
                        continue
                elif KOREAN:
                    text=measurement_anchors.localize_cohort(part,text,matcher)
                if KOREAN and '_{' in part:
                    text = normalize_restored_indices(part, text)
                if prefix:
                    text = prefix[1] + text
                display = f'{SECTION_NAMES[heading[1].lower()]}: {text}' if heading else text
                reasons[index] = 'output_too_long' if len(tokens) >= output_limit - 1 else rejection_reason(part, text, index in strict, matcher)
                if enforce_terms and reasons[index] is None and not terms_satisfied(part, text):
                    reasons[index] = 'term_changed'
                if reasons[index] is None:
                    results[index] = display
                    break
                if include_drafts and not re.search(r'\b(?:PXM|PXQ|QZX)\s*\d|\b(?:IVT901|IVV902|FOT903|MVP904|VCT905)\b',
                    INLINE_MATH_ID.sub('', text), re.I) and (
                    INLINE_MATH_ID.findall(part) == INLINE_MATH_ID.findall(text)
                ) and (
                    re.search(r'[가-힣]' if KOREAN else r'[A-Za-zÀ-ÖØ-öø-ÿ]{3,}', text)
                    and text.strip().casefold() != part.strip().casefold()
                ):
                    rank = (len(tokens) < output_limit - 1, not re.search(r'⁇|\ufffd', text),
                            preserves_source_literals(part, text),
                            not KOREAN or preserves_scientific_context(part, text))
                    if part not in best_effort or rank > best_effort[part][0]:
                        best_effort[part] = (rank, display, reasons[index])
        return results, reasons

    parts = []
    ranges = []
    series_by_index = {}
    titles = set()
    glossaries = {}
    effects = {}
    fixed = {}
    for block in blocks:
        start = len(parts)
        definitions = glossary(block['text']) if KOREAN and block['text'].count(';') >= 3 else None
        effect = NESTED_EFFECT.fullmatch(block['text']) if KOREAN and block['id'].startswith('section-heading-') else None
        if block['id'].startswith('title-'):
            titles.add(start)
            parts.append(block['text'])
        elif definitions:
            label, names, terms = definitions
            glossaries[block['id']] = label, names
            parts.extend(terms)
        elif effect:
            label, driver, mediator, outcome = effect.groups()
            effects[block['id']] = re.sub(r'^Appendix\s+', '부록 ', label or '', flags=re.I)
            parts.extend((driver, mediator, outcome))
        else:
            heading = SECTION_HEADING.fullmatch(block['text'].strip()) if KOREAN else None
            if heading:
                prefix = f'{heading[1]}. ' if heading[1] else ''
                fixed[start] = prefix + SECTION_NAMES[heading[2].lower()]
                parts.append(block['text'])
            else:
                for sentence in sentences(block['text']):
                    series = statistical_tail(sentence) if KOREAN and not spellings(sentence) else None
                    corr = CORRELATION_TAIL.fullmatch(sentence) if KOREAN and not spellings(sentence) else None
                    if series or corr:
                        head, tail = series or corr.groups()
                        series_by_index[len(parts)] = (sentence, (': ' if series else ' ') + tail)
                        sentence = head + '.'
                    parts.append(sentence)
        if definitions or effect:
            for index in range(start, len(parts)):
                term = GLOSSARY_TERMS.get(parts[index].lower())
                if term:
                    fixed[index] = term
        if policy:
            for i in range(start,len(parts)):
                exact=policy.exact_fragment(parts[i])
                if exact is not None:fixed[i]=exact
        ranges.append(range(start, len(parts)))
    important = {index for block, bounds in zip(blocks, ranges, strict=True)
                 if block['id'].startswith(('title-', 'abstract-')) for index in bounds}
    pending = [index for index in range(len(parts)) if index not in fixed]
    translated, issues_for_parts = run([parts[index] for index in pending],
        {offset for offset, index in enumerate(pending) if index in titles},
        strict={offset for offset, index in enumerate(pending) if index in important})
    results = [fixed.get(index) for index in range(len(parts))]
    reasons = [None] * len(parts)
    for index, text, reason in zip(pending, translated, issues_for_parts, strict=True):
        results[index], reasons[index] = text, reason

    priority = [index for index, result in enumerate(results) if result is None]
    if priority:
        options, _ = run([parts[index] for index in priority],
                         {offset for offset, index in enumerate(priority) if index in titles},
                         strict={offset for offset, index in enumerate(priority) if index in important}, alternatives=True)
        for index, option in zip(priority, options, strict=True):
            if option is not None:
                results[index], reasons[index] = option, None

    contexts = [index for index in priority if results[index] is None and reasons[index] in {
        'experimental_context_changed', 'scientific_context_missing',
    }]
    if contexts:
        options, _ = run([parts[index] for index in contexts],
                         {offset for offset, index in enumerate(contexts) if index in titles},
                         strict={offset for offset, index in enumerate(contexts) if index in important},
                         alternatives=True, protect_context=True)
        for index, option in zip(contexts, options, strict=True):
            if option is not None:
                results[index], reasons[index] = option, None

    numeric = [index for index in priority if results[index] is None and reasons[index] in {
        'number_changed', 'identifier_changed', 'notation_changed', 'quantity_or_unit_changed',
        'dose_route_changed_or_unclear', 'invalid_translation', 'chemical_name_changed',
        'reference_identifier_changed', 'scientific_context_missing',
    } and retry_literals(parts[index])]
    if numeric:
        options, _ = run([parts[index] for index in numeric],
                         {offset for offset, index in enumerate(numeric) if index in titles},
                         strict={offset for offset, index in enumerate(numeric) if index in important},
                         alternatives=True, protect_numbers=True)
        for index, option in zip(numeric, options, strict=True):
            if option is not None:
                results[index], reasons[index] = option, None
    dense = [index for index in numeric if results[index] is None and len(retry_literals(parts[index])) >= 5]
    if dense:
        # In dense measurements the decoder sometimes loses the usual marker
        # spelling. Keep the same literals and checks on a second encoding.
        options, _ = run([parts[index] for index in dense],
                         {offset for offset, index in enumerate(dense) if index in titles},
                         strict={offset for offset, index in enumerate(dense) if index in important},
                         alternatives=True, protect_numbers=True, literal_marker='QZX')
        for index, option in zip(dense, options, strict=True):
            if option is not None:
                results[index], reasons[index] = option, None

    if KOREAN:
        # Transliterated proper names can contain glyphs outside the tokenizer
        # vocabulary. Retry the original sentence, restoring each name exactly once per occurrence.
        name_failures = [index for index in priority if results[index] is None and reasons[index] == 'invalid_translation'
                         and any(word.istitle() and not word.isascii() for word in parts[index].split())]
        options, _ = run([parts[i] for i in name_failures], alternatives=True, protect_names=True,
                         strict={j for j, i in enumerate(name_failures) if i in important})
        for index, option in zip(name_failures, options, strict=True):
            if option is not None:
                results[index], reasons[index] = option, None
        structured = [(index, result) for index in priority if results[index] is None
                      and (result := measurement_list(parts[index])) is not None]
        introductions, _ = run([head for _, (head, _) in structured], alternatives=True)
        for (index, (_, series)), head in zip(structured, introductions, strict=True):
            if head is None:
                continue
            candidate = f'{head.rstrip(".:")}: {series}'
            if rejection_reason(parts[index], candidate, index in important, matcher) is None:
                results[index], reasons[index] = candidate, None

        schedules = [(index, parsed) for index in priority if results[index] is None
                     and index not in titles and (parsed := timing_list(parts[index])) is not None]
        # Copy each time, relation and row label from the parser. Decode only
        # the shared introduction and the individual events, which may repeat.
        fragments = dict.fromkeys(
            fragment for _, (heading, head, rows) in schedules
            for fragment in (heading, head, *(event for row in rows.values() for _, _, event in row))
            if fragment and fixed_timing_phrase(fragment) is None)
        decoded, _ = run(list(fragments), alternatives=True)
        fragment_translations = dict(zip(fragments, decoded, strict=True))
        for index, (heading, head, rows) in schedules:
            introduction = fragment_translations[head]
            label_text = fixed_timing_phrase(heading) or fragment_translations.get(heading)
            if not introduction or (heading and not label_text):
                continue
            points = []
            for label, row in rows.items():
                events = []
                for duration, relation, event in row:
                    name = fixed_timing_phrase(event) or fragment_translations.get(event)
                    if not name:
                        break
                    if re.match(r'^medication\s+and\s+', event, re.I):
                        name = re.sub(r'^(?:의약품|약물|약)(?:\s*치료)?(?=\s*(?:및|과|와|\b))', '투약', name)
                    if re.match(r'^completion of\b', event, re.I):
                        name = re.sub(r'\s*완성$', ' 완료', name)
                    duration = re.sub(r'\s*(?:minutes?|min)$', '분', duration, flags=re.I)
                    events.append(' '.join(filter(None, (name.rstrip('. '), duration, TIMING_RELATIONS[relation]))))
                if len(events) != len(row):
                    break
                points.append(f'{" 및 ".join(events)}({label})')
            if len(points) == len(rows):
                prefix = f'{label_text.rstrip(".: ")}: ' if label_text else ''
                candidate = f'{prefix}{introduction.rstrip(".: ")}: {"; ".join(points)}.'
                if rejection_reason(parts[index], candidate, index in important, matcher) is None:
                    results[index], reasons[index] = candidate, None

    retry_parts, retry_ranges = [], {}
    for index, text in enumerate(results):
        if text is not None or index in titles:
            continue
        clauses, template = retry_clauses(parts[index])
        if len(clauses) < 2:
            continue
        start = len(retry_parts)
        retry_parts.extend(clauses)
        retry_ranges[index] = (range(start, len(retry_parts)), template)
    retries, clause_reasons = run(retry_parts)
    context_clauses = [index for index, reason in enumerate(clause_reasons)
                       if reason in {'experimental_context_changed', 'scientific_context_missing'}]
    if context_clauses:
        patched, _ = run([retry_parts[index] for index in context_clauses],
                         alternatives=True, protect_context=True, protect_numbers=True)
        for index, option in zip(context_clauses, patched, strict=True):
            if option is not None:
                retries[index] = option
    misses = [index for index, result in enumerate(retries) if result is None and retry_literals(retry_parts[index])]
    if misses:
        patched, _ = run([retry_parts[index] for index in misses], alternatives=True, protect_numbers=True)
        for index, option in zip(misses, patched, strict=True):
            if option is not None:
                retries[index] = option
    for index, (bounds, template) in retry_ranges.items():
        # Replace a sentence with the clause-based result only if the entire
        # retry is valid. Otherwise keep the original sentence intact.
        if all(retries[i] is not None for i in bounds):
            translated_clauses = [retries[i] for i in bounds]
            combined = template.format(*(value.rstrip('. ') for value in translated_clauses)) + (
                '.' if parts[index].endswith('.') else ''
            ) if template else ' '.join(translated_clauses)
            if rejection_reason(parts[index], combined, index in important, matcher) is None:
                results[index] = combined

    if KOREAN and include_drafts:
        # If a decoder cannot copy all labels, render the exact bound sources and
        # decode the intervening prose. Never silently discard an untranslated
        # span. Mark the result for review since independent chunks can sound awkward.
        fragments, plans = {}, {}
        connectors={'and':'및','or':'또는','versus':'대','vs.':'대','of':'의','to':'~','by':'에 의해'}
        for index, sentence in enumerate(parts):
            if results[index] is not None or (matcher and spellings(sentence)):continue
            ss=measurement_anchors.eligible(sentence,matcher)
            if not ss:continue
            # Only replace a rejected whole-sentence draft if it actually lost
            # a bound fact, not just because another validator raised a warning.
            old=best_effort.get(sentence)
            if old and all(x.target in old[1] for x in ss) and not measurement_anchors.physical_mismatch(sentence,old[1]):
                continue
            plan=[];pos=0
            def add_free(t):
                t=t.strip()
                if not t:return
                if re.search('[A-Za-z]{2}',t) and t.lower() not in connectors and not re.fullmatch(r'(?:PXM\d{4}|[A-Z]{1,4})[\W\d]*',t):
                    fragments[t]=None;plan.append((False,t))
                else:plan.append((True,connectors.get(t.lower(),t)))
            for x in ss:
                add_free(sentence[pos:x.start]);plan.append((True,x.target));pos=x.end
            add_free(sentence[pos:]);plans[index]=plan
        if fragments:
            decoded,_=run(list(fragments),alternatives=True,extended=True,copy_facts=False)
            fragments.update(zip(fragments,decoded))
        for index,plan in plans.items():
            pieces=[t if fixed_piece else fragments[t] for fixed_piece,t in plan]
            if not all(pieces):continue
            candidate=' '.join(pieces)
            if not re.search('[가-힣]',candidate) or measurement_anchors.physical_mismatch(parts[index],candidate):continue
            # The integrity check is intentionally stricter than the best-effort
            # display policy. A failed rescue cannot displace a better draft.
            if rejection_reason(parts[index],candidate,index in important,matcher) is None:
                best_effort[parts[index]]=((True,True,True,True),candidate,'scientific_alignment_review')
                reasons[index]='scientific_alignment_review'
        # Keep a readable whole-sentence review draft if segmentation also fails.
        raw=[i for i in plans if parts[i] not in best_effort]
        if raw:
            opts,_=run([parts[i] for i in raw],alternatives=True,extended=True,copy_facts=False)
            for i,value in zip(raw,opts):
                if value:best_effort[parts[i]]=((True,False,False,False),value,'scientific_alignment_review')

    if retry_drafts:
        pending = [index for index, result in enumerate(results) if result is None]
        recovered, _ = run([parts[index] for index in pending],
            {offset for offset, index in enumerate(pending) if index in titles},
            strict={offset for offset, index in enumerate(pending) if index in important},
            alternatives=True, protect_numbers=True, literal_marker='QZX', extended=True)
        for index, text in zip(pending, recovered, strict=True):
            if text is not None:
                results[index], reasons[index] = text, None

    def terms_satisfied(source, translation):
        if policy:
            return policy.satisfied(source, translation)
        return Counter(matcher.findall(source)) == Counter(matcher.findall(translation))

    missing_terms = set()
    if matcher:
        retry_terms = []
        for index, part in enumerate(parts):
            targets = policy.targets(part) if policy else matcher.findall(part)
            expected = len(targets)
            if not expected:
                continue
            adjusted = (policy.restore_known_readings(part, results[index]) if policy
                        else preserve_aliases(results[index], Counter(targets), matcher))
            if adjusted and adjusted != results[index] and rejection_reason(part, adjusted, index in important, matcher) is None:
                results[index] = adjusted
            if results[index] and terms_satisfied(part, results[index]):
                continue
            missing_terms.add(index)
            if expected <= (MAX_RETRY_TERMS if policy else 3):
                retry_terms.append(index)
        repaired, _ = run([parts[index] for index in retry_terms],
            {offset for offset, index in enumerate(retry_terms) if index in titles},
            strict={offset for offset, index in enumerate(retry_terms) if index in important},
            alternatives=True, enforce_terms=True)
        for index, text in zip(retry_terms, repaired, strict=True):
            if text is not None:
                results[index], reasons[index] = text, None
                missing_terms.discard(index)
        # Dense numeric sentences sometimes lose a placeholder when EVERY
        # term and number is masked. Leave unrelated numbers visible for a
        # second alignment pass. Only project corroborated noun spans onto the
        # accepted sentence; retain all its other words, formulas and numbers.
        align = [i for i in retry_terms if i in missing_terms and results[i] and KOREAN and policy
                 and any(rule.action=='keep' and ' ' in v for rule,v in policy.targets(parts[i]))]
        witnesses,_ = run([parts[i] for i in align],{j for j,i in enumerate(align) if i in titles},
                          strict={j for j,i in enumerate(align) if i in important},
                          alternatives=True,enforce_terms=True,terms_only=True)
        for i,witness in zip(align,witnesses,strict=True):
            updated=policy.project_readings(parts[i],results[i],witness,agreed_korean_reading)
            if updated!=results[i] and rejection_reason(parts[i],updated,i in important,matcher) is None:
                results[i]=updated
                if terms_satisfied(parts[i],updated):missing_terms.discard(i)

    # Reassemble the immutable rows also on the warning path. No partial
    # translation may lose the numeric suffix when the introduction fails.
    for index, (whole, tail) in series_by_index.items():
        head = parts[index]
        parts[index] = whole
        def with_rows(value):
            return value.rstrip(' .:') + tail
        if results[index]:
            results[index] = with_rows(results[index])
        elif head in best_effort:
            rank, candidate, reason = best_effort[head]
            best_effort[whole] = rank, with_rows(candidate), reason
    translations, partial, skipped, drafts = [], [], unreadable.copy(), []
    for block, bounds in zip(blocks, ranges, strict=True):
        if include_drafts:
            for index in bounds:
                if results[index] is None and parts[index] in best_effort:
                    reasons[index] = best_effort[parts[index]][2]
        issues.extend(
            {'id': block['id'], 'sentence': sentence, 'reason': reasons[index]}
            for sentence, index in enumerate(bounds, 1) if results[index] is None
        )
        if any(results[i] is None for i in bounds):
            sentences_for_review = []
            if include_drafts:
                for index in bounds:
                    row = draft_sentence(parts[index], results[index], reasons[index])
                    if results[index] is None and parts[index] in best_effort:
                        row['candidate'] = best_effort[parts[index]][1]
                    sentences_for_review.append(row)
                drafts.append({'id': block['id'], 'sentences': sentences_for_review})
            preview = ' '.join(row.get('translation') or row.get('candidate') or row['text'] for row in sentences_for_review)
            if any(row.get('translation') or row.get('candidate') for row in sentences_for_review) and (
                Counter(INLINE_MATH_ID.findall(block['text'])) == Counter(INLINE_MATH_ID.findall(preview))
            ):
                translations.append({'id': block['id'], 'translation': preview})
                partial.append(block['id'])
            else:
                skipped.append(block['id'])
            continue
        values = [results[i] for i in bounds]
        if block['id'] in glossaries:
            label, names = glossaries[block['id']]
            terms = '; '.join(f'{name}, {value.rstrip(".")}' for name, value in zip(names, values, strict=True))
            translation = f'{label}. {terms}.' if label else terms + '.'
        elif block['id'] in effects:
            driver, mediator, outcome = (value.rstrip('.') for value in values)
            outcome = re.sub(r'\b([A-Z]{2,6})의$', r'\1', outcome)
            translation = f'{effects[block["id"]]}{mediator} 변화가 {outcome}에 미치는 영향에 대한 {driver}의 효과'
        else:
            translation = ' '.join(values)
        if policy:
            translation = policy.adjust_particles(block['text'], translation)
        translations.append({'id': block['id'], 'translation': translation})
    output = {'translations': translations, 'partial': partial, 'skipped': skipped, 'unreadable': unreadable, 'issues': issues}
    if missing_terms:
        output['termMisses'] = [block['id'] for block, bounds in zip(blocks, ranges, strict=True)
                                if any(index in missing_terms for index in bounds)]
    if include_drafts:
        output['drafts'] = drafts
    return finish(output)


def validate_candidates(blocks, candidates, include_drafts=False):
    translations, skipped, issues, unreadable, drafts = [], [], [], [], []
    for block, candidate in zip(blocks, candidates, strict=True):
        identifier, original = block['id'], block['text']
        if candidate is not None and block.get('literals'):
            candidate = restore_literals(candidate, block['literals'])
        if UNREADABLE_SOURCE.search(original):
            reason = 'unreadable_source'
            unreadable.append(identifier)
        elif candidate is None:
            reason = 'invalid_translation'
        else:
            clean = re.sub(r'\s+', ' ', candidate).strip()
            if KOREAN:
                clean = normalize_title(original, clean) if identifier.startswith('title-') else normalize_paper_terms(original, clean)
            reason = rejection_reason(original, clean, True)
        if reason:
            if include_drafts and reason != 'unreadable_source':
                parts = [part for part in sentences(original) if part.strip()]
                drafts.append({'id': identifier, 'sentences': [
                    draft_sentence(part, None, reason) for part in parts
                ]})
                issues.extend({'id': identifier, 'sentence': number, 'reason': reason}
                              for number in range(1, len(parts) + 1))
            else:
                issues.append({'id': identifier, 'reason': reason})
            skipped.append(identifier)
        else:
            translations.append({'id': identifier, 'translation': clean})
    result = {'translations': translations, 'partial': [], 'skipped': skipped, 'unreadable': unreadable, 'issues': issues}
    if include_drafts:
        result['drafts'] = drafts
    return result


def process_request(data):
    if isinstance(data, dict):
        if 'candidates' in data:
            return validate_candidates(data['blocks'], data['candidates'], data.get('includeDrafts', False))
        return translate(data['blocks'], include_drafts=data.get('includeDrafts', False),
                         keep_terms=data.get('keepTerms', ()), terminology=data.get('terminology'),
                         retry_drafts=data.get('retryDrafts', False))
    return translate(data)


if __name__ == '__main__':
    if sys.argv[1:] == ['--stream']:
        for line in sys.stdin.buffer:
            print(json.dumps(process_request(json.loads(line))), flush=True)
    else:
        print(json.dumps(process_request(json.loads(sys.stdin.buffer.read()))))
