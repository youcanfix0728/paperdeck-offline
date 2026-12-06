$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$repo = Split-Path $PSScriptRoot -Parent
$version = (Get-Content (Join-Path $PSScriptRoot manifest.json) -Raw | ConvertFrom-Json).version
$outputDir = Join-Path $repo 'output/zotero'
[void][IO.Directory]::CreateDirectory($outputDir)
$output = Join-Path $outputDir "paperdeck-zotero-$version.xpi"
$inputs = [ordered]@{
  'manifest.json' = 'zotero/manifest.json'
  'bootstrap.js' = 'zotero/bootstrap.js'
  'reader.sys.mjs' = 'zotero/reader.sys.mjs'
  'reader.css' = 'zotero/reader.css'
  'translation.css' = 'public/translation.css'
  'shared/pdf-inline.js' = 'public/pdf-inline.js'
  'shared/pdf-layout.js' = 'public/pdf-layout.js'
  'shared/pdf-protection.js' = 'public/pdf-protection.js'
  'shared/translation-overlay.js' = 'public/translation-overlay.js'
  'fonts/pretendard/PretendardVariable.woff2' = 'public/fonts/pretendard/PretendardVariable.woff2'
  'fonts/pretendard/LICENSE.txt' = 'public/fonts/pretendard/LICENSE.txt'
}
$temporary = Join-Path $outputDir "$([guid]::NewGuid()).zip"
try {
  $zip = [IO.Compression.ZipFile]::Open($temporary, 'Create')
  try {
    foreach ($entry in $inputs.GetEnumerator()) {
      [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $repo $entry.Value), $entry.Key)
    }
  } finally {
    $zip.Dispose()
  }
  Move-Item -LiteralPath $temporary -Destination $output -Force
  Write-Output $output
} finally {
  if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
}
