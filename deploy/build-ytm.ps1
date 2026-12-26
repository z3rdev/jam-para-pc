# Monta a extensão do YouTube Music: extension-ytm/ + extension/jam.js + ícones.
#   .\deploy\build-ytm.ps1                      gera dist\jam-youtube-music (carregue no navegador) e o .zip
#   .\deploy\build-ytm.ps1 -Server wss://...    com outro servidor padrão
# Sem -Server usa JAM_SERVER (deploy\deploy.local.ps1); sem nenhum, a pessoa configura em Ajustes > Avançado.
param([string]$Server = "")
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$localCfg = Join-Path $PSScriptRoot "deploy.local.ps1"
if (-not $Server) {
  if (Test-Path $localCfg) { . $localCfg }
  $Server = $env:JAM_SERVER
}
$ws = if ($Server) { $Server.TrimEnd('/') -replace '^http', 'ws' } else { "" }

$out = Join-Path $root "dist\jam-youtube-music"
if (Test-Path $out) { Remove-Item $out -Recurse -Force }
New-Item -ItemType Directory -Force $out | Out-Null
Copy-Item (Join-Path $root "extension-ytm\*") $out
Copy-Item (Join-Path $root "server\assets\icon-192.png"), (Join-Path $root "server\assets\icon-512.png") $out

$utf8 = [Text.UTF8Encoding]::new($false)
$js = [IO.File]::ReadAllText((Join-Path $root "extension\jam.js"))
if ($js -notmatch "JAM_VERSION = '([\d.]+)'") { throw "jam.js sem JAM_VERSION" }
$ver = $Matches[1]
if ($js -notmatch "const DEFAULT_SERVER = '[^']*';") { throw "jam.js sem const DEFAULT_SERVER" }
$js = [regex]::Replace($js, "const DEFAULT_SERVER = '[^']*';", "const DEFAULT_SERVER = '$ws';")
[IO.File]::WriteAllText((Join-Path $out "jam.js"), $js, $utf8)
# A versão é a mesma do jam.js.
$mf = Join-Path $out "manifest.json"
[IO.File]::WriteAllText($mf, ([IO.File]::ReadAllText($mf) -replace '"version": "[\d.]+"', "`"version`": `"$ver`""), $utf8)

$zip = Join-Path $root "dist\jam-youtube-music.zip"
Compress-Archive -Path (Join-Path $out "*") -DestinationPath $zip -Force
Write-Host "==> Jam para YouTube Music v$ver em $out"
if (-not $ws) { Write-Host "(sem servidor padrão)" -ForegroundColor Yellow }
