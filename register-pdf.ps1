[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$launcher = Join-Path $PSScriptRoot 'Paperdeck.exe'
if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) {
    throw 'Build Paperdeck.exe before registering it.'
}

$classes = 'HKCU:\Software\Classes'
$type = "$classes\Paperdeck.Pdf"
$command = "$type\shell\open\command"
$openWith = "$classes\.pdf\OpenWithProgids"
$application = "$classes\Applications\Paperdeck.exe"
foreach ($key in $command, $openWith, "$application\shell\open\command") {
    if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force | Out-Null }
}
Set-Item -LiteralPath $type -Value 'Paperdeck PDF'
Set-Item -LiteralPath $command -Value ('"{0}" "%1"' -f $launcher)
Set-Item -LiteralPath "$application\shell\open\command" -Value ('"{0}" "%1"' -f $launcher)
New-ItemProperty -LiteralPath $openWith -Name 'Paperdeck.Pdf' -PropertyType String -Value '' -Force | Out-Null
New-ItemProperty -LiteralPath $application -Name FriendlyAppName -PropertyType String -Value 'Paperdeck' -Force | Out-Null
Write-Host 'Paperdeck is available under Open with. Choose it in Windows to change the default PDF app.'
