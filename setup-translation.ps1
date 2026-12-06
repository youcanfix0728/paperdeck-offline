param([switch]$Offline)
$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
    $env:UV_CACHE_DIR = Join-Path $PSScriptRoot 'translation-local\.cache\uv'
    $runtime = 'translation-local/.venv/Scripts/python.exe'
    if (-not (Test-Path $runtime)) {
        if ($Offline) { throw 'Prepare the Python environment before checking offline.' }
        uv venv translation-local/.venv --python 3.11
        if ($LASTEXITCODE -ne 0) { throw 'Could not create translation environment.' }
    }
    if ($Offline) {
        & $runtime -c 'import ctranslate2, sentencepiece, onnxruntime, pypdfium2'
    } else {
        uv pip install --python $runtime 'ctranslate2==4.8.0' 'sentencepiece==0.2.3' 'pypdfium2==5.15.2' 'onnxruntime==1.27.0'
    }
    if ($LASTEXITCODE -ne 0) { throw 'Could not prepare translation runtime.' }
    $layoutArgs = @()
    if ($Offline) { $layoutArgs += '--offline' }
    & $runtime 'translation-local/setup_layout.py' @layoutArgs
    if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the layout model.' }
    $model = 'translation-local/models/opus-en-ko'
    $modelFiles = @('model.bin', 'config.json', 'source.spm', 'target.spm', 'shared_vocabulary.json')
    $missing = @($modelFiles | Where-Object { -not (Test-Path -LiteralPath (Join-Path $model $_) -PathType Leaf) })
    if ($missing.Count -eq 0) { return }
    if ($Offline) { throw 'The offline English-to-Korean model is incomplete.' }
    if (Test-Path $model) { throw 'Move the incomplete local translation model before regenerating it.' }

    $builder = 'analysis-service/.venv/Scripts/python.exe'
    if (-not (Test-Path $builder)) {
        $builder = 'translation-local/.cache/model-builder/Scripts/python.exe'
        if (-not (Test-Path $builder)) {
            uv venv 'translation-local/.cache/model-builder' --python 3.11
            if ($LASTEXITCODE -ne 0) { throw 'Could not create the model conversion environment.' }
        }
        uv pip install --python $builder --index-url https://download.pytorch.org/whl/cpu 'torch==2.7.1'
        if ($LASTEXITCODE -ne 0) { throw 'Could not install the CPU model converter dependency.' }
        uv pip install --python $builder 'transformers==5.22.1'
        if ($LASTEXITCODE -ne 0) { throw 'Could not install Transformers.' }
    }
    $env:PYTHONPATH = (Resolve-Path 'translation-local/.venv/Lib/site-packages').Path
    $env:HF_HUB_OFFLINE = '1'
    & $builder 'translation-local/setup_model.py'
    if ($LASTEXITCODE -ne 0) { throw 'Could not convert the translation model.' }
} finally {
    Pop-Location
}
