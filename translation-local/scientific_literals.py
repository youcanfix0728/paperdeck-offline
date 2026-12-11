"""Copy scientific literals through a local translation retry."""
from collections import Counter
import re


# Order matters: match a citation or a scientific measurement as one unit before
# considering its component numbers. Bare acronyms remain available to the model.
_NUMBER = r"[+−-]?(?:\d+(?:[.,]\d+)*|\.\d+)"
MULTIPART_RATIO = r"(?<![\w:])\d+(?:\s*:\s*\d+){2,}(?!\d|:)"
MASS_AREA_PRODUCT = r"(?:[µμ]g|mg|g)\s*[•·⋅]\s*m(?:²|\^2)"
GLYCAN_LITERAL = r"(?<![\wαβ])([αβ])\s*[-‐‑–]\s*(glucomannan|glucan)\b"
RAISED_LABEL = r"(?<![A-Za-z0-9_])[A-Z][A-Z0-9]{1,15}\^\{[A-Z]+\}"
STRAIN_MARKER = r"[Δ↓](?=\s*(?:[A-Za-z0-9_]{2,}|[가-힣),.;]|$))"
CHEMICAL_LABEL = r"\b[A-Z]{1,8}\d*[-‐‑–]\d+\s*\(\s*[NOPS]\s*-\s*(?:[^()\n]|\([^()\n]{1,65}\)){1,150}\)"
PK_SYMBOL = r"(?<![A-Za-z0-9_])(?:AUC\s*(?:∞|inf|end)|[Ct]\s*max|t\s*half|k\s*el|V\s*d)(?![A-Za-z0-9_])"
WEB_URL = r"https?://[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:[/?#](?:[A-Za-z0-9._~:/?#@!$&'*+,;=%-]*[A-Za-z0-9_~/#=&%+-])?)?"
_UNIT = r"(?:[µμmnpf]?(?:mol|g|L|l)|kg|cm|mm|min|m|h|s|cells?)(?:[²³]|\^[23]|⁻¹|\^\s*[−-]\s*1)?"
THRESHOLD_UNIT = rf"(?:%|(?:mm\s*Hg|years?|months?|weeks?|days?|minutes?|seconds?|hours?|{_UNIT})(?:\s*/\s*{_UNIT}){{0,3}}(?![A-Za-z]))"
THRESHOLD = re.compile(rf"(?<![-=<>])(?P<op><=|>=|[<>≤≥])\s*(?P<value>{_NUMBER})(?:\s*(?P<unit>{THRESHOLD_UNIT}))?")
_AUTHOR = r"[A-ZÀ-ÖØ-Þ][\w'’‐-]+"
_CITATION = rf"{_AUTHOR}(?:\s+(?:and\s+{_AUTHOR}|et\s+al\.))?,\s*(?:18|19|20)\d{{2}}[a-z]?"
_SYMBOL = r"[A-Za-zσ][A-Za-z0-9]{0,5}(?:_\{[A-Za-z0-9_,⋅·/-]+\}|∗)"
_RATIO_SYMBOL = r"[A-Za-z0-9\U0001D400-\U0001D7FF]"
_INDEXED_VARIABLE = r"[A-Za-z][A-Za-z0-9_]{0,15}(?:[_^]\{[A-Za-z0-9_,⋅·/-]+\})?"
_ASSIGNMENT_BASE = rf"(?:{_INDEXED_VARIABLE}|{_NUMBER})"
_ASSIGNMENT = (
    rf"(?<![A-Za-z0-9_]){_INDEXED_VARIABLE}\s*=\s*{_ASSIGNMENT_BASE}"
    rf"(?:\s*[·⋅×*/]\s*(?:\(\s*{_ASSIGNMENT_BASE}\s*[+−–-]\s*{_ASSIGNMENT_BASE}\s*\)|{_ASSIGNMENT_BASE}))+"
    r"(?![A-Za-z0-9_])"
)
SCIENTIFIC_RELATION = (
    rf"{_ASSIGNMENT}"
    rf"|(?<![A-Za-z0-9_]){_SYMBOL}\s*/\s*{_SYMBOL}\s*=\s*{_SYMBOL}"
    rf"|(?<![A-Za-z0-9_])[A-Za-z]{{1,4}}\s*[x×·]\s*[A-Za-z]\s*[≪≫≤≥]\s*{_SYMBOL}"
    rf"|(?<![A-Za-z0-9_])[A-Za-z][A-Za-z0-9]{{0,5}}(?:\s+[a-zA-Z]{{1,8}})?\s*[≪≫≤≥]\s*"
    rf"{_RATIO_SYMBOL}{{1,6}}(?:\s+{_RATIO_SYMBOL}{{1,3}})?\s*/\s*{_RATIO_SYMBOL}{{1,6}}(?!{_RATIO_SYMBOL}|\s*mm\s*Hg\b)"
    r"|(?<![\w])[OΘΩ]\(\s*[A-Za-z0-9\U0001D400-\U0001D7FF²³⁴⁵⁶⁷⁸⁹⁰+−*/^_{}\s]{1,64}\)"
    r"|(?<![A-Za-z0-9_])[A-Za-z]\s*[∈∉]\s*[A-Za-z](?:\(\s*[A-Za-z0-9]\s*\))?(?![A-Za-z0-9_])"
)
_EXPRESSION = re.compile(
    rf"{WEB_URL}"
    r"|(?<![A-Za-z0-9])PXM\d{4}(?![A-Za-z0-9])"
    rf"|\({_CITATION}(?:;\s*{_CITATION})*\)"
    r"|\[(?:\d+(?:\s*[-–,]\s*\d+)*)\]"
    r"|[αβ]\s*[-‐‑–]\s*[Cc]arotene\b"
    rf"|{GLYCAN_LITERAL}"
    rf"|{CHEMICAL_LABEL}"
    rf"|(?<![\w.])(?:[<>≤≥]\s*)?{_NUMBER}\s*/\s*{_NUMBER}\s*mm\s*Hg(?![A-Za-z])"
    rf"|{THRESHOLD.pattern}"
    rf"|{MULTIPART_RATIO}"
    rf"|(?:{SCIENTIFIC_RELATION})"
    rf"|\(\s*{PK_SYMBOL}\s*\)"
    rf"|{RAISED_LABEL}(?:\[\d+(?:\s*[-–,]\s*\d+)*\])*"
    r"|(?<![A-Za-z0-9_])[A-Z][A-Za-z]{1,7}\d{2,}\s*[Δ↓](?![A-Za-z])"
    rf"|{STRAIN_MARKER}"
    rf"|(?<![\w.]){_NUMBER}[-‐‑–]fold\b"
    r"|\b(?:Figures?|Tables?|Equations?|Fig\.|Eq\.)\s+\d+[a-zA-Z]?\b"
    r"(?:,\s*[A-Z](?![\w.]))*"
    r"|(?<!\w)[A-Za-z]\s*[⋅·]\s*[A-Za-z](?!\w)"
    r"|(?<!\w)[xyz]-axis\b"
    r"|(?<![A-Za-z0-9])[xyz][¹²³⁴⁵⁶⁷⁸⁹](?!\w)"
    rf"|(?<![A-Za-z0-9σ]){_SYMBOL}(?:\s*[−+=]\s*{_SYMBOL})*"
    r"|(?<![A-Za-z])(?:min|h|s)\s*(?:\^\s*[−-]\s*1|⁻¹)(?![A-Za-z0-9])"
    r"|(?<![A-Za-z0-9])[A-Z]{1,8}[-‐‑–]\d+(?:[A-Za-z][A-Za-z0-9]*)?(?![A-Za-z0-9])"
    rf"|(?<![\w.]){_NUMBER}\s*{MASS_AREA_PRODUCT}(?![A-Za-z0-9])"
    rf"|\[\s*{_NUMBER}\s*%\s*,\s*{_NUMBER}\s*%\s*\]"
    rf"|(?<![\w.]){_NUMBER}(?:\s*(?:,\s+(?:(?:and|or)\s+)?|\s+(?:and|or)\s+|·)\s*{_NUMBER})+"
    rf"\s*(?:%|{_UNIT}(?:\s*/\s*{_UNIT}){{0,3}})(?!\w|\.\d)"
    rf"|(?<![\w.])(?:(?:[Rr]²|[pP])\s*(?:[=<>≤≥])\s*)?{_NUMBER}"
    rf"(?:\s*(?:±|[–−]|(?<!\s)-|:)\s*{_NUMBER}|\s*[×x]\s*10(?:\s*\^\s*[+−-]?\d+|[⁺⁻⁰¹²³⁴⁵⁶⁷⁸⁹]+))?"
    rf"(?:\s*(?:%|°\s*[CF]|{_UNIT}(?:\s*/\s*{_UNIT}){{0,3}}))?(?!\w|\.\d)"
)
_MARKER = re.compile(r"(?<![A-Za-z0-9])PXQ(\d{4})(?![A-Za-z0-9])", re.I)


def compile_terms(terms):
    if not terms:
        return None
    alternatives = [
        r'(?:\s+|\s*[-‐‑–]\s*)'.join(map(re.escape, re.split(r'[\s‐‑–-]+', term)))
        for term in sorted(terms, key=len, reverse=True)
    ]
    return re.compile(r'(?<![A-Za-z0-9_])(?:' + '|'.join(alternatives) + r')(?![A-Za-z0-9_])', re.I)


def protect_literals(text, terms=None):
    values = []

    def replace(match):
        values.append(match.group())
        return f"PXQ{len(values):04d}"

    pattern = _EXPRESSION if terms is None else re.compile(
        rf'(?:{_EXPRESSION.pattern})|(?i:{terms.pattern})')
    return pattern.sub(replace, text), values


def literal_spans(text):
    return [(match.start(), match.end(), match.group()) for match in _EXPRESSION.finditer(text)]


def mask_spans(text, spans):
    pieces, values = [], []
    previous = 0
    for start, end, value in sorted(spans):
        values.append(value)
        pieces.extend((text[previous:start], f'PXQ{len(values):04d}'))
        previous = end
    return ''.join([*pieces, text[previous:]]), values


def restore_markers(text, replacements):
    if Counter(int(marker) - 1 for marker in _MARKER.findall(text)) != Counter(replacements.keys()):
        return None
    return _MARKER.sub(lambda match: replacements[int(match[1]) - 1], text)


def restore_literals(text, values, deferred=()):
    return restore_markers(text, {index: f'PXQ{index + 1:04d}' if index in deferred else value
                                  for index, value in enumerate(values)})
