"""Recover prose and original glyph boxes from a PDF with inline math fonts."""

from collections import Counter
from contextlib import closing
from ctypes import byref, c_double, c_int, create_string_buffer
from dataclasses import dataclass
import json
import re
import sys

import pypdfium2 as pdfium
from pypdfium2 import raw


MATH_FONT = re.compile(r"math|cm(?:ex|mi|sy)\d|msam|msbm", re.I)
WORDS = re.compile(r"[A-Za-z]{2,}")
BODY = re.compile(r"[A-Za-z]{3,}")
MATH_OPERATORS = {"sup", "argmin", "argmax", "lim", "exp"}
HYPHENATED_PREFIX = {"one", "two", "three", "four", "multi", "time", "dose", "x", "y", "z", "low", "high"}
RUN_ON_RESULT = re.compile(
    r"(?<=[a-z])\s+hence\s+(?=(?:[\w-]+\s+){1,12}(?:are|were|is|was|can|could)\b)"
)


@dataclass(eq=False)
class Glyph:
    index: int
    text: str
    font: str
    size: float
    x: float
    baseline: float
    box: tuple
    space_before: bool

    @property
    def math(self):
        return bool(MATH_FONT.search(self.font))


def read_glyphs(page):
    origin, _, _, ceiling = page.get_bbox()
    x, y, flags = c_double(), c_double(), c_int()
    buffer = create_string_buffer(256)
    glyphs = []
    with closing(page.get_textpage()) as text:
        for index in range(min(text.count_chars(), 18000)):
            character = chr(raw.FPDFText_GetUnicode(text, index)).replace("\u00ad", "-")
            if character == "\x02" and raw.FPDFText_IsHyphen(text, index) == 1:
                character = "-"
            if character.isspace() or not character.isprintable():
                continue
            if not raw.FPDFText_GetCharOrigin(text, index, byref(x), byref(y)):
                continue
            left, bottom, right, top = text.get_charbox(index)
            # A PDF text matrix can scale a nominal one-point font. Loose
            # bounds include the effective size in page coordinates.
            _, font_bottom, _, font_top = text.get_charbox(index, loose=True)
            size = (font_top - font_bottom) / 1.42
            if top <= bottom or right <= left or size < 1:
                continue
            length = raw.FPDFText_GetFontInfo(text, index, buffer, len(buffer), byref(flags))
            font = buffer.value.decode("ascii", "replace").split("+")[-1] if 0 < length <= len(buffer) else ""
            space = index > 0 and chr(raw.FPDFText_GetUnicode(text, index - 1)).isspace()
            glyphs.append(Glyph(index, character, font, size, x.value - origin, ceiling - y.value,
                                (left - origin, ceiling - top, right - origin, ceiling - bottom), space))
    return glyphs


def bounds(glyphs, padding=0):
    return (min(g.box[0] for g in glyphs) - padding, min(g.box[1] for g in glyphs) - padding,
            max(g.box[2] for g in glyphs) + padding, max(g.box[3] for g in glyphs) + padding)


def group_words(glyphs, size):
    tokens = []
    for glyph in sorted(glyphs, key=lambda g: g.x):
        gap = glyph.box[0] - tokens[-1][-1].box[2] if tokens else float("inf")
        if gap <= size * (.08 if glyph.space_before else .18):
            tokens[-1].append(glyph)
        else:
            tokens.append([glyph])
    return tokens


def spell(group):
    return "".join(g.text for g in group)


def prose_word(group):
    value = spell(group).strip("().,;:'’–—-0123456789")
    return bool(WORDS.search(value) or re.fullmatch(r"(?:e\.g|i\.e)", value, re.I)) and \
        value.lower() not in MATH_OPERATORS and not any(g.math for g in group)


def prose_rows(glyphs, size):
    rows = []
    base = sorted((g for g in glyphs if not g.math and abs(g.size - size) <= size * .085), key=lambda g: g.baseline)
    for glyph in base:
        if rows and abs(rows[-1][0] - glyph.baseline) <= size * .048:
            rows[-1][1].append(glyph)
        else:
            rows.append((glyph.baseline, [glyph]))
    output = []
    for y, group in rows:
        tokens = group_words(group, size)
        words = sum(len(BODY.findall(spell(token))) for token in tokens if prose_word(token))
        short_tail = output and len(tokens) <= 3 and y - output[-1]["y"] <= size * 1.5 and \
            bool(re.fullmatch(r"[a-z]+(?:\s+[a-z]+)*[.:]", " ".join(spell(token) for token in tokens)))
        if words < 2 and not short_tail:
            continue
        output.append({"y": y, "base": group, "tokens": tokens, "extras": []})
    return output


def attach_glyphs(rows, glyphs, size):
    used = {g for row in rows for g in row["base"]}
    left, _, right, _ = bounds(used)
    top = rows[0]["y"] - .92 * size
    bottom = rows[-1]["y"] + .48 * size
    for glyph in glyphs:
        if glyph in used:
            continue
        cx = (glyph.box[0] + glyph.box[2]) / 2
        cy = (glyph.box[1] + glyph.box[3]) / 2
        if not top <= cy <= bottom or not left - size * .35 <= cx <= right + size * .35:
            continue
        if not (glyph.math or glyph.size < size * .88):
            continue

        def score(row):
            distance = abs(row["y"] - .26 * size - cy)
            notation = [token for token in row["tokens"] if not prose_word(token)]
            closest = min((abs(g.x - cx) for token in notation for g in token), default=size * 4)
            # A displaced index belongs in a gap between prose words. Prefer
            # that row over one whose letter merely intersects the math box.
            crosses_word = any(token[0].box[0] + .35 < cx < token[-1].box[2] - .35
                               for token in row["tokens"] if prose_word(token))
            return distance + min(closest, size * 1.2) * .46 + (size * .76 if crosses_word else 0)

        row = min(rows, key=score)
        row["extras"].append(glyph)


def parse_row(row, size):
    # Source phrase boundaries follow the prose font and baseline. Auxiliary
    # glyphs attach to the space between those phrases, never to a word inside.
    text, slots = [], []
    remaining = sorted(row["extras"], key=lambda g: g.x)
    run = []

    def flush(edge):
        while remaining and remaining[0].x < edge:
            run.append(remaining.pop(0))
        if not run:
            return
        spell_run = spell(sorted(run, key=lambda g: g.x))
        ordinal = re.fullmatch(r"([a-z])th(?:and([a-z])th)?", spell_run)
        if ordinal:
            text.append(f"{ordinal[1]}-th" + (f" and {ordinal[2]}-th" if ordinal[2] else ""))
        elif any(g.math or g.size < size * .88 for g in run) and re.search(r"[A-Za-z0-9⋅…∑∫]", spell_run):
            trailing_period = max(run, key=lambda g: g.x)
            ends_sentence = trailing_period.text == "." and len(run) > 1
            if ends_sentence:
                run.remove(trailing_period)
            slots.append(list(run))
            text.append(None)
            if ends_sentence:
                text.append(".")
        else:
            text.extend(spell(token) for token in group_words(run, size))
        run.clear()

    for token in row["tokens"]:
        if prose_word(token):
            flush(token[0].x)
            text.append(spell(token))
        else:
            run.extend(token)
    flush(float("inf"))
    return text, slots


def join_words(tokens):
    output = []
    for token in tokens:
        if re.match(r"^[a-z]", token) and output and re.search(r"[A-Za-z][-‐‑\u00ad]$", output[-1]):
            before = output[-1][:-1]
            output[-1] = before + ("-" if before.lower() in HYPHENATED_PREFIX else "") + token
        else:
            output.append(token)
    return re.sub(r"\s+([.,;:!?])", r"\1", " ".join(output))


def split_paragraphs(rows, size, script_only=False):
    groups = []
    for row in rows:
        left, _, right, _ = bounds(row["base"])
        prev = groups[-1][-1] if groups else None
        if prev:
            oldleft, _, _, _ = bounds(prev["base"])
            beginning = spell(row["tokens"][0]).strip()
            follows_figure = script_only and spell(prev["tokens"][-1]).rstrip(".") in {"Fig", "Eq"}
            heading = beginning.rstrip(".").isdigit() and not follows_figure
            indent = left - oldleft > .86 * size and right > left + size * 7 and re.match(r"^[A-Z]", beginning)
            new = row["y"] - prev["y"] > (1.98 if script_only else 1.63) * size or heading or indent
        else:
            new = True
        if new:
            groups.append([])
        groups[-1].append(row)
    return groups


def overlaps(a, b):
    return min(a[2], b[2]) - max(a[0], b[0]) > .14 and min(a[3], b[3]) - max(a[1], b[1]) > .14


def read_script_paragraph(group, column, size):
    base = {g for row in group for g in row["base"]}
    start, end = min(g.index for g in base), max(g.index for g in base)
    nearby = {g.index: g for g in column if start <= g.index <= end}
    source = set(base)
    characters = []
    previous = None
    suffix = []
    scripts = 0
    for index in range(start, end + 1):
        glyph = nearby.get(index)
        if glyph not in base:
            if (glyph and previous and glyph.size < size * .84 and glyph.text.isalnum() and not glyph.space_before and
                    (previous.text.isalnum() or previous.text == "-") and index == previous.index + 1 + len(suffix)):
                offset = glyph.baseline - previous.baseline
                # PDFium keeps a wrapped subscript next to its base in text
                # order even when their ink is on opposite sides of a row.
                if .12 * size < offset < .48 * size or (
                    previous.text == "-" and glyph.x < previous.x and size < offset < 2.5 * size
                ):
                    suffix.append(glyph)
            continue
        if suffix:
            if previous.text == "-":
                characters.pop()
            characters.append("_{" + spell(suffix) + "}")
            source.update(suffix)
            scripts += 1
            suffix.clear()
        if previous:
            line_break = abs(glyph.baseline - previous.baseline) > size * .8
            if line_break and previous.text == "-" and not glyph.space_before:
                if len(characters) > 1 and characters[-1] == "-" and glyph.text.isalpha() and characters[-2] != " ":
                    characters.pop()
            elif glyph.space_before or line_break and glyph.text not in ",.;:":
                characters.append(" ")
        characters.append(glyph.text)
        previous = glyph
    if scripts < 2:
        return "", source
    return "".join(characters), source


def recover(page):
    width, height = page.get_size()
    if page.get_rotation():
        return []
    glyphs = read_glyphs(page)
    script_only = sum(g.math for g in glyphs) < 24
    sizes = Counter(round(g.size, 1) for g in glyphs if g.text.isascii() and g.text.isalpha() and not g.math)
    if not sizes:
        return []
    size = sizes.most_common(1)[0][0]
    columns = [[g for g in glyphs if g.x < width / 2], [g for g in glyphs if g.x >= width / 2]]
    layout = [prose_rows(column, size) for column in columns]
    if any(len(rows) < 5 for rows in layout):
        return []
    paragraphs = []
    for rows, column in zip(layout, columns, strict=True):
        for group in split_paragraphs(rows, size, script_only):
            if len(group) < 2:
                continue
            tokens, formulas = [], []
            if script_only:
                text, source = read_script_paragraph(group, column, size)
            else:
                attach_glyphs(group, column, size)
                source = set()
                for row in group:
                    text, slots = parse_row(row, size)
                    pending = iter(slots)
                    for part in text:
                        if part is None:
                            ink = next(pending)
                            formulas.append({"box": bounds(ink, .35), "glyphs": [g.box for g in ink]})
                            tokens.append(f"PXM{len(formulas):04d}")
                        else:
                            tokens.append(part)
                    source.update(row["base"])
                    source.update(row["extras"])
                if not formulas or len(formulas) > 24:
                    continue
                text = join_words(tokens)
            # A missing sentence boundary can attach a consequence to the
            # preceding relative clause when translated as a single sentence.
            text = RUN_ON_RESULT.sub(". Hence, ", text)
            if len(BODY.findall(text)) < 9:
                continue
            area = bounds(source, .45)
            nearby = [g for g in glyphs if g not in source and overlaps(area, g.box)]
            cover = None
            if nearby:
                # A tall inline delimiter can straddle the next paragraph's
                # bounding box. Erase only owned glyph ink in that case.
                if any(overlaps(g.box, neighbor.box) for g in source for neighbor in nearby):
                    continue
                cover = sorted(g.box for g in nearby)
            left, top, right, bottom = area
            for neighbor in nearby:
                _, a, _, b = neighbor.box
                if (a + b) / 2 < (top + bottom) / 2:
                    top = max(top, b + .7)
                else:
                    bottom = min(bottom, a - .7)
            if bottom - top < size * 1.5:
                continue
            for formula in formulas:
                own = set(formula["glyphs"])
                formula["neighbors"] = sorted(g.box for g in source if g.box not in own and
                                               any(overlaps(rect, g.box) for rect in own))
            if area[0] < 0 or area[1] < 0 or area[2] > width or area[3] > height:
                continue
            paragraphs.append({"text": text, "box": area, "textBox": (left, top, right, bottom),
                               "cover": cover, "formulas": formulas, "fontSize": size,
                               "rows": [row["y"] for row in group]})
    return sorted(paragraphs, key=lambda item: (item["box"][1], item["box"][0]))


def main():
    number = int(sys.argv[1])
    with pdfium.PdfDocument(sys.stdin.buffer.read()) as doc:
        if not 1 <= number <= len(doc):
            raise ValueError("Page out of range.")
        with closing(doc[number - 1]) as page:
            result = {"size": page.get_size(), "blocks": recover(page)}
    print(json.dumps(result, ensure_ascii=True))


if __name__ == "__main__":
    main()
