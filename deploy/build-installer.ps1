# Compila o instalador com o seu servidor da Jam embutido (quem baixa do seu site não precisa digitar nada).
# Rode no PowerShell deste PC:   .\deploy\build-installer.ps1
# O servidor vem do parâmetro -Server, da variável JAM_SERVER ou do arquivo deploy\deploy.local.ps1
# (fora do git), por exemplo:
#   $env:JAM_SERVER = "https://jam.seudominio.com"
# Sem servidor, o instalador sai como o do GitHub: pede o endereço na primeira vez.
param([string]$Server = "")
$ErrorActionPreference = "Stop"
$localCfg = Join-Path $PSScriptRoot "deploy.local.ps1"
if (Test-Path $localCfg) { . $localCfg }
if ($Server) { $env:JAM_SERVER = $Server }
if (-not $env:JAM_SERVER) { throw "Diga qual servidor embutir: -Server https://jam.seudominio.com, `$env:JAM_SERVER ou deploy\deploy.local.ps1" }
Write-Host "==> Instalador com o servidor $env:JAM_SERVER"
Push-Location (Join-Path (Split-Path $PSScriptRoot -Parent) "installer")
try {
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "Falha ao compilar o instalador" }
} finally { Pop-Location }
