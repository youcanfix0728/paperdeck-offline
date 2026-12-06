import os
from pathlib import Path
import re
import subprocess
from urllib.error import HTTPError
from urllib.request import Request

import pypdfium2 as pdfium
import pytest

from benchmark import HTTP, request_export, running_server


ROOT = Path(__file__).resolve().parents[1]


def test_layout_terms_translation_and_searchable_pdf(tmp_path):
    path = tmp_path / 'synthetic-paper.pdf'
    subprocess.run(['node', str(ROOT / 'tests/sample-paper.mjs'), str(path)], cwd=ROOT, check=True)
    data = path.read_bytes()
    with running_server(Path(os.environ.get('PAPERDECK_TEST_RUNTIME', ROOT))) as (origin, _):
        output, stats = request_export(origin, data, 1)
        assert stats['pages'] == stats['layoutPages'] == 1
        assert stats['translated'] >= 2 and stats['unresolved'] == 0
        assert stats['termMatches'] >= 1 and stats['termPreserved'] == stats['termMatches']
        assert stats['outputPages'] == 2 and stats['missingGlyphs'] == 0
        with pytest.raises(HTTPError) as error:
            request_export(origin, data, 2)
        assert error.value.code == 422
        with pytest.raises(HTTPError) as error:
            HTTP.open(Request(origin + '/api/export/pdf', data=data, headers={'Content-Type': 'application/pdf'}))
        assert error.value.code == 403
    assert path.read_bytes() == data
    with pdfium.PdfDocument(output) as pdf:
        assert len(pdf) == 2
        assert 'Pharmacokinetic observation' in pdf[0].get_textpage().get_text_range()
        text = pdf[1].get_textpage().get_text_range()
        assert re.search('[가-힣]{2,}', text)
        assert 'glomerular filtration rate' in text
        assert re.search(r'12\s*mg\s*/\s*L', text)
