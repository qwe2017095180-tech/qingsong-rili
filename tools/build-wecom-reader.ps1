# Build the Windows x64 OCR reader from source. Run from a local checkout.
[CmdletBinding()]
param([switch]$InstallForCurrentUser)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$metadata = Join-Path $env:SystemRoot 'System32\WinMetadata'
$refs = foreach ($name in 'Foundation','Media','Globalization','Storage','Graphics') {
    '/r:' + (Join-Path $metadata "Windows.$name.winmd")
}
$target = Join-Path $root 'lib\WecomReader.exe'
$source = Join-Path $root 'lib\WecomReader.cs'
& $compiler /nologo /optimize+ /target:exe /platform:x64 "/out:$target" /r:System.Drawing.dll /r:System.Web.Extensions.dll /r:System.Runtime.dll /r:System.Runtime.WindowsRuntime.dll @refs $source
if ($LASTEXITCODE -ne 0) { throw 'WeCom reader compilation failed.' }
if ($InstallForCurrentUser) {
    $dir = Join-Path $env:LOCALAPPDATA 'QingsongRili'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    Copy-Item -LiteralPath $target -Destination (Join-Path $dir 'WecomReader.exe')
}
