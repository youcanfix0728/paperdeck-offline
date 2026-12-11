"""Assemble the r19 portable app using the pinned r18 runtime and r19 model directory."""
import argparse
import hashlib
import json
import os
import subprocess
import tempfile
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = '41b85edbb3ed1129b7f4405aed438ef8886a1987218f9855978b442013dee335'
MODEL = {
    'config.json': '72901fbd8abd89fb5cf4a388f26fc681f5c4c58a1e1a88b30b879f107270e7ee',
    'model.bin': '5ed1040a6f0778c27cdb30cf28e79c77ff3d401cc37c5166dcc26c3bcc4b761b',
    'shared_vocabulary.json': 'e9d0300fce8fa7a734a7cede1b0faf9dba3328432652e607d2c8eebdb026e8b1',
    'source.spm': '3d0591e65c49541d82f48df33d7b322c3d4ee7aa0ee8747f9a7f9355dbf22c95',
    'target.spm': '3d2aa641a0890d8966ab8703b109895a4e522713ce99b4a0192bfacb495bc97c',
}

def verify(path, expected):
    with path.open('rb') as f:
        if hashlib.file_digest(f,'sha256').hexdigest()!=expected:
            raise ValueError(f'Unexpected file hash: {path.name}')

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    for name in ('r18_zip','model_dir','output_zip'):
        parser.add_argument(name,type=Path)
    args=parser.parse_args()
    verify(args.r18_zip,RUNTIME)
    for name,expected in MODEL.items():
        verify(args.model_dir/name,expected)
    tl=ROOT/'translation-local'
    profile=json.loads((tl/'model-profiles.json').read_text('utf8'))
    if profile['activePair']!='en-ko' or profile['pairs']['en-ko']['directory']!='models/opus-en-ko':
        raise ValueError('Unexpected default model profile')
    compiler=Path(os.environ['WINDIR'])/'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    with tempfile.TemporaryDirectory() as tmp:
        exe=Path(tmp)/'Paperdeck.exe'
        version=Path(tmp)/'Version.cs'
        version.write_text('[assembly: System.Reflection.AssemblyVersion("1.0.0.19")]',encoding='ascii')
        subprocess.run([str(compiler),'/nologo','/target:winexe','/platform:x64','/reference:System.Windows.Forms.dll',
                        '/out:'+str(exe),str(ROOT/'PaperdeckLauncher.cs'),str(version)],check=True)
        launcher=exe.read_bytes()
    with ZipFile(args.r18_zip) as base, ZipFile(args.output_zip,'x',ZIP_DEFLATED,compresslevel=5) as out:
        out.writestr('Paperdeck.exe',launcher)
        # Only runtime artifacts are inherited. Source files and glossary come from this checkout.
        for n in base.namelist():
            if n.startswith(('translation-local/.venv/','translation-local/models/pp-doclayout-v4/','node_modules/')) or n in ('node.exe','licenses/Node.js.txt'):
                out.writestr(n,base.read(n))
        for n in ('server.mjs','launcher.mjs','chatgpt-connection.mjs','export-pdf.mjs','pdf-export.mjs',
                  'translation-service.mjs','local-translation-worker.mjs','local-multilingual-worker.mjs',
                  'LICENSE','package.json','MODEL_CARD.md','MODEL_SOURCES.md','README.md'):
            out.write(ROOT/n,n)
        for n in ('ThirdParty.md','Apache-2.0.txt'):
            out.write(ROOT/'windows'/n,'licenses/'+n)
        for n in ('translate.py','model-profiles.json','setup_en_fr.py','setup_layout.py','scientific_literals.py',
                  'measurement_anchors.py','cohort_summary.py','pdf_math_layout.py','pdf_layout_regions.py',
                  'layout_reading_order.py','terminology.py','mesh_terms.json','mesh_catalog.py','mesh-2026.sqlite'):
            out.write(tl/n,'translation-local/'+n)
        for p in sorted((ROOT/'public').rglob('*')):
            if p.is_file() and p.suffix.lower() in ('.js','.css','.html','.ttf','.woff2','.txt'):
                out.write(p,p.relative_to(ROOT).as_posix())
        for n in MODEL:
            out.write(args.model_dir/n,'translation-local/models/opus-en-ko/'+n)

if __name__=='__main__':
    main()
