# Envia o servidor da Jam para a VPS e sobe/atualiza o container "jam-server".
# Rode no PowerShell deste PC:   .\deploy\deploy.ps1
# Precisa de um atalho SSH com login por chave no ~/.ssh/config. Qual atalho: parâmetro -Server,
# variável JAM_SSH_HOST ou o arquivo deploy\deploy.local.ps1 (fora do git), por exemplo:
#   $env:JAM_SSH_HOST = "minha-vps"
param(
  [string]$Server = "",
  [string]$RemoteDir = "/opt/jam-server"
)
$ErrorActionPreference = "Stop"
$localCfg = Join-Path $PSScriptRoot "deploy.local.ps1"
if (Test-Path $localCfg) { . $localCfg }
if (-not $Server) { $Server = $env:JAM_SSH_HOST }
if (-not $Server) { throw "Diga para qual servidor enviar: -Server <atalho-ssh>, `$env:JAM_SSH_HOST ou deploy\deploy.local.ps1" }

$srv = Join-Path (Split-Path $PSScriptRoot -Parent) "server"
if (-not (Test-Path (Join-Path $srv ".env"))) { throw "Falta server\.env" }

# A página de convite oferece a extensão para download: vai junto em server/public/jam.js.
$pub = Join-Path $srv "public"
New-Item -ItemType Directory -Force $pub | Out-Null
Copy-Item (Join-Path (Split-Path $PSScriptRoot -Parent) "extension\jam.js") (Join-Path $pub "jam.js") -Force
# O jam.js do git vem sem servidor: grava o do dono (JAM_SERVER, em wss://) na cópia que o site serve.
if ($env:JAM_SERVER) {
  $ws = ($env:JAM_SERVER.TrimEnd('/') -replace '^https://', 'wss://' -replace '^http://', 'ws://')
  $jsPath = Join-Path $pub "jam.js"
  $js = [IO.File]::ReadAllText($jsPath)
  if ($js -notmatch "const DEFAULT_SERVER = '[^']*';") { throw "jam.js sem const DEFAULT_SERVER" }
  $js = [regex]::Replace($js, "const DEFAULT_SERVER = '[^']*';", "const DEFAULT_SERVER = '$ws';")
  [IO.File]::WriteAllText($jsPath, $js, [Text.UTF8Encoding]::new($false))
} else { Write-Host "(sem JAM_SERVER: o jam.js publicado vai sem servidor padrão)" -ForegroundColor Yellow }
# Extensão do YouTube Music (/youtube-music), com o mesmo servidor.
& (Join-Path $PSScriptRoot "build-ytm.ps1")
Copy-Item (Join-Path (Split-Path $PSScriptRoot -Parent) "dist\jam-youtube-music.zip") (Join-Path $pub "jam-youtube-music.zip") -Force
# Instalador (se já foi compilado com `npm run build` em installer/).
$exe = Join-Path (Split-Path $PSScriptRoot -Parent) "installer\src-tauri\target\release\jam-instalador.exe"
if (Test-Path $exe) {
  # Assinatura (.\deploy\sign.ps1): nunca publica um EXE assinado com o certificado de teste.
  $sig = Get-AuthenticodeSignature $exe
  if ($sig.SignerCertificate -and $sig.SignerCertificate.Subject -match '\(TESTE\)') { throw "O instalador está assinado com o certificado de TESTE. Recompile (npm run build) e assine com o da Certum: .\deploy\sign.ps1" }
  if ($sig.Status -eq 'Valid') { Write-Host "==> Instalador assinado: $($sig.SignerCertificate.Subject)" }
  else { Write-Host "(instalador SEM assinatura: o Windows vai mostrar o aviso de app desconhecido. Para assinar: .\deploy\sign.ps1)" -ForegroundColor Yellow }
  # Servidor embutido (.\deploy\build-installer.ps1): sem ele, quem baixa teria que digitar o endereço.
  if ($env:JAM_SERVER) {
    $host_ = $env:JAM_SERVER.TrimEnd('/') # com https:// (o jam.js embutido tem o domínio com wss://)
    $bytes = [IO.File]::ReadAllBytes($exe)
    if ([Text.Encoding]::ASCII.GetString($bytes).IndexOf($host_) -lt 0) { throw "O instalador não tem o servidor $host_ embutido. Compile com: .\deploy\build-installer.ps1" }
  } else { Write-Host "(sem JAM_SERVER: o instalador publicado vai pedir o endereço do servidor)" -ForegroundColor Yellow }
  Copy-Item $exe (Join-Path $pub "Jam-para-PC.exe") -Force
} else { Write-Host "(instalador não compilado: a página de convite mostra a instalação manual)" }
# Versões publicadas (o servidor também lê a da extensão direto do jam.js).
$cargo = Get-Content (Join-Path (Split-Path $PSScriptRoot -Parent) "installer\src-tauri\Cargo.toml") -Raw
$instVer = if ($cargo -match '(?m)^version\s*=\s*"([^"]+)"') { $Matches[1] } else { $null }
$extVer = if ((Get-Content (Join-Path $pub "jam.js") -Raw) -match "JAM_VERSION\s*=\s*'([^']+)'") { $Matches[1] } else { $null }
if (-not (Test-Path $exe)) { $instVer = $null }
[IO.File]::WriteAllText((Join-Path $pub "versions.json"), (@{ installer = $instVer; extension = $extVer } | ConvertTo-Json -Compress))
Write-Host "==> Extensão v$extVer · instalador v$instVer"

$tgz = Join-Path $env:TEMP "jam-server.tgz"
Write-Host "==> Empacotando $srv"
tar -czf $tgz --exclude=node_modules --exclude=*.log -C $srv .
if ($LASTEXITCODE) { throw "tar falhou" }

Write-Host "==> Enviando para $Server"
scp $tgz "${Server}:/tmp/jam-server.tgz"
if ($LASTEXITCODE) { throw "scp falhou" }
Remove-Item $tgz

$remote = @"
set -e
mkdir -p $RemoteDir
rm -rf $RemoteDir/src
tar -xzf /tmp/jam-server.tgz -C $RemoteDir
rm -f /tmp/jam-server.tgz
chmod 600 $RemoteDir/.env
cd $RemoteDir
docker compose up -d --build
for i in `$(seq 1 20); do
  s=`$(docker inspect -f '{{.State.Health.Status}}' jam-server)
  [ "`$s" = healthy ] && break
  sleep 2
done
docker logs --tail 15 jam-server
echo "saude: `$s"
[ "`$s" = healthy ]
"@ -replace "`r", ""
Write-Host "==> Subindo o container na VPS"
ssh $Server $remote
if ($LASTEXITCODE) { throw "o deploy na VPS falhou (veja a saída acima)" }

Write-Host ""
Write-Host "Container no ar. No Nginx Proxy Manager, o proxy host deve apontar para jam-server:8787 (Websockets Support ligado)."
