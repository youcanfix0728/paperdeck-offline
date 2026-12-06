$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$source = Join-Path $PSScriptRoot 'export-addon'
$version = (Get-Content (Join-Path $source 'manifest.json') -Raw | ConvertFrom-Json).version
$out = Join-Path (Split-Path $PSScriptRoot -Parent) 'output/zotero'
[void][IO.Directory]::CreateDirectory($out)
$temporary = Join-Path $out "$([guid]::NewGuid()).zip"
$package = Join-Path $out "paperdeck-export-$version.xpi"
try {
    [IO.Compression.ZipFile]::CreateFromDirectory($source, $temporary)
    Move-Item -LiteralPath $temporary -Destination $package -Force
    Write-Output $package
} finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
}
