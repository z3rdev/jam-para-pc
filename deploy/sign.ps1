# Assina o instalador (Jam-para-PC.exe) com o certificado de assinatura de código da Certum.
# Rode no PowerShell deste PC, depois de `npm run build` em installer/ e antes do deploy:
#   .\deploy\sign.ps1
#
# Antes, uma vez: abra o SimplySign Desktop e faça login (código do app SimplySign no celular).
# Enquanto estiver logado, o certificado aparece no Windows (Cert:\CurrentUser\My) e o signtool usa.
#
# Opções:
#   -Thumbprint ABC123...   usa esse certificado (senão procura sozinho um da Certum válido)
#   -File caminho.exe       assina outro arquivo
#   -Test                   assina com um certificado autoassinado de TESTE (só para conferir o
#                           script; o Windows não confia nele e o deploy recusa um EXE assim)
param(
  [string]$File = (Join-Path (Split-Path $PSScriptRoot -Parent) "installer\src-tauri\target\release\jam-instalador.exe"),
  [string]$Thumbprint = $env:JAM_SIGN_THUMBPRINT,
  [string]$TimestampUrl = "http://time.certum.pl",
  [switch]$Test
)
$ErrorActionPreference = "Stop"

if (-not (Test-Path $File)) { throw "Não achei $File. Compile antes: cd installer; npm run build" }

# signtool vem com o Windows SDK.
$signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin" -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -match '\\x64\\' } | Sort-Object FullName -Descending | Select-Object -First 1
if (-not $signtool) { throw "signtool.exe não encontrado. Instale o Windows SDK (componente 'Signing Tools')." }

$codeSigning = '1.3.6.1.5.5.7.3.3'
if ($Test) {
  $cert = Get-ChildItem Cert:\CurrentUser\My | Where-Object { $_.Subject -eq 'CN=Jam para PC (TESTE)' } | Select-Object -First 1
  if (-not $cert) {
    $cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Jam para PC (TESTE)' -CertStoreLocation Cert:\CurrentUser\My -NotAfter (Get-Date).AddDays(30)
  }
  $TimestampUrl = $null # carimbo de tempo não vale para certificado de teste
} elseif ($Thumbprint) {
  $cert = Get-Item "Cert:\CurrentUser\My\$($Thumbprint -replace '\s','')" -ErrorAction SilentlyContinue
  if (-not $cert) { throw "Certificado $Thumbprint não está em Cert:\CurrentUser\My. O SimplySign Desktop está logado?" }
} else {
  $cert = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert |
    Where-Object { $_.Issuer -match 'Certum' -and $_.NotAfter -gt (Get-Date) -and $_.HasPrivateKey } |
    Sort-Object NotAfter -Descending | Select-Object -First 1
  if (-not $cert) {
    throw "Nenhum certificado de assinatura da Certum válido em Cert:\CurrentUser\My. Abra o SimplySign Desktop, faça login e rode de novo (ou passe -Thumbprint)."
  }
}
if (-not ($cert.EnhancedKeyUsageList.ObjectId -contains $codeSigning)) { throw "O certificado $($cert.Subject) não é de assinatura de código." }

Write-Host "==> Assinando $(Split-Path $File -Leaf)"
Write-Host "    certificado: $($cert.Subject)"
Write-Host "    emissor:     $($cert.Issuer)  (válido até $($cert.NotAfter.ToString('dd/MM/yyyy')))"

$sargs = @('sign', '/sha1', $cert.Thumbprint, '/fd', 'sha256', '/d', 'Jam para PC', '/du', 'https://github.com/z3rdev/jam-para-pc')
if ($TimestampUrl) { $sargs += @('/tr', $TimestampUrl, '/td', 'sha256') }
$sargs += $File
& $signtool.FullName @sargs
if ($LASTEXITCODE -ne 0) { throw "signtool falhou (código $LASTEXITCODE)" }

$sig = Get-AuthenticodeSignature $File
Write-Host "==> Assinatura: $($sig.Status) · $($sig.SignerCertificate.Subject)"
if ($sig.TimeStamperCertificate) { Write-Host "    carimbo de tempo: $($sig.TimeStamperCertificate.Subject)" }
if (-not $Test -and $sig.Status -ne 'Valid') { throw "A assinatura não ficou válida: $($sig.StatusMessage)" }
