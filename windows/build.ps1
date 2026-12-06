param(
    [string]$InnoCompiler = (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source,
    [string]$DependenciesRoot
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
if (-not $DependenciesRoot) { $DependenciesRoot = $root }
$DependenciesRoot = (Resolve-Path -LiteralPath $DependenciesRoot).Path
if (-not $InnoCompiler -or -not (Test-Path -LiteralPath $InnoCompiler)) {
    throw 'Install Inno Setup 6 and provide its ISCC.exe with -InnoCompiler.'
}
$version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
if ($version -notmatch '^(\d{1,4}\.\d{1,4}\.\d{1,4})(?:-rc\.(\d{1,4}))?$') { throw 'Use a release or an RC version.' }
$build = if ($Matches[2]) { $Matches[2] } else { '65535' }
$fileVersion = "$($Matches[1]).$build"
$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$node = (Get-Command node.exe).Source
$python = Join-Path $DependenciesRoot 'translation-local/.venv/Scripts/python.exe'
$output = Join-Path $root 'output/windows'
$work = Join-Path $output ([Guid]::NewGuid().ToString('N'))
$payloadRoot = Join-Path $work 'payload'
[void][IO.Directory]::CreateDirectory($work)

$launcher = Join-Path $work 'Paperdeck.exe'
$launcherVersion = Join-Path $work 'Version.cs'
Set-Content -LiteralPath $launcherVersion -Value "[assembly: System.Reflection.AssemblyVersion(`"$fileVersion`")]" -Encoding ascii
& $compiler /nologo /target:winexe /platform:x64 /reference:System.Windows.Forms.dll "/out:$launcher" (Join-Path $root 'PaperdeckLauncher.cs') $launcherVersion
if ($LASTEXITCODE -ne 0) { throw 'Launcher compilation failed.' }
$payload = Join-Path $work 'payload.zip'
& $python (Join-Path $PSScriptRoot 'build_payload.py') $node $launcher $payload --dependencies $DependenciesRoot
if ($LASTEXITCODE -ne 0) { throw 'Runtime packaging failed.' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::ExtractToDirectory($payload, $payloadRoot)
& $InnoCompiler "/DAppVersion=$version" "/DFileVersion=$fileVersion" "/DPayloadRoot=$payloadRoot" "/O$output" (Join-Path $PSScriptRoot 'Paperdeck.iss')
if ($LASTEXITCODE -ne 0) { throw 'Inno Setup compilation failed.' }
Get-Item -LiteralPath (Join-Path $output "Paperdeck-Setup-$version-x64.exe")
