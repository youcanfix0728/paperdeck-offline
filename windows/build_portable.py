"""Assemble the r20 portable and upgrade archives using the public r19 ZIP and Medical pack."""
import argparse
import hashlib
import json
import os
import subprocess
import tempfile
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = 'bf8383868d1c753e92b380eb051d9b3bcc5ab454fa520ee2a3ff46f7ab929336'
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
    for name in ('r19_zip','medical_pack','output_zip','upgrade_zip'):
        parser.add_argument(name,type=Path)
    args=parser.parse_args()
    verify(args.r19_zip,RUNTIME)
    verify(args.medical_pack, '6a10053cb68983cbc533cc63cf09a6978bc5266ee1efa1b7f05517e6f3c88bf5')
    tl=ROOT/'translation-local'
    profile=json.loads((tl/'model-profiles.json').read_text('utf8'))
    if profile['activePair']!='en-ko' or profile['pairs']['en-ko']['directory']!='models/opus-en-ko':
        raise ValueError('Unexpected default model profile')
    compiler=Path(os.environ['WINDIR'])/'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    with tempfile.TemporaryDirectory() as tmp:
        exe=Path(tmp)/'Paperdeck.exe'
        version=Path(tmp)/'Version.cs'
        version.write_text('[assembly: System.Reflection.AssemblyVersion("1.0.0.20")]',encoding='ascii')
        subprocess.run([str(compiler),'/nologo','/target:winexe','/platform:x64','/reference:System.Windows.Forms.dll',
                        '/out:'+str(exe),str(ROOT/'PaperdeckLauncher.cs'),str(version)],check=True)
        launcher=exe.read_bytes()
    model_dir = 'translation-local/models/opus-en-ko/'
    changes = {'Paperdeck.exe':launcher, model_dir+'r20-medical.pdelta':args.medical_pack.read_bytes()}
    with ZipFile(args.r19_zip) as base:
        for name,expected in MODEL.items():
            with base.open(model_dir+name) as stream:
                if hashlib.file_digest(stream,'sha256').hexdigest() != expected:
                    raise ValueError('Wrong r19 model: '+name)
        for name in base.namelist():
            if name in changes or name.startswith(('translation-local/models/', 'translation-local/.venv/', 'node_modules/')) or name in ('node.exe','licenses/Node.js.txt'):
                continue
            src = ROOT/'windows'/Path(name).name if name.startswith('licenses/') else ROOT/name
            data = src.read_bytes()
            if data != base.read(name):
                changes[name] = data
        changes['translation-local/model_delta.py'] = (tl/'model_delta.py').read_bytes()
        with ZipFile(args.upgrade_zip,'x',ZIP_DEFLATED,compresslevel=5) as update:
            for n,data in changes.items():
                update.writestr(n,data)
        with ZipFile(args.output_zip,'x',ZIP_DEFLATED,compresslevel=5) as out:
            for n in dict.fromkeys([*base.namelist(), *changes]):
                out.writestr(n,changes[n] if n in changes else base.read(n))

if __name__=='__main__':
    main()
