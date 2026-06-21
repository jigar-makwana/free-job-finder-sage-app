<#
.SYNOPSIS
  Generate a self-signed TLS cert for local HTTPS and create the
  `sage-tls` Secret the Gateway terminates with.

.DESCRIPTION
  Local development only (browsers will warn on the self-signed cert — accept it,
  or trust the CA). For anything shared, use a real cert (e.g. cert-manager +
  Let's Encrypt) in a Secret of the same name. Requires `openssl` on PATH.
#>
param(
  [string]$Namespace = "default",
  [string]$SecretName = "sage-tls"
)
$ErrorActionPreference = "Stop"
$tmp = Join-Path $env:TEMP "sage-tls"
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$crt = Join-Path $tmp "tls.crt"
$key = Join-Path $tmp "tls.key"

# openssl writes key-generation progress to stderr; redirect it so PowerShell's
# stop-on-error does not abort on non-error output.
openssl req -x509 -newkey rsa:2048 -nodes -keyout $key -out $crt -days 825 `
  -subj "/CN=job-search.local" `
  -addext "subjectAltName=DNS:localhost,DNS:job-search.local,IP:127.0.0.1" 2>$null

kubectl create secret tls $SecretName --cert=$crt --key=$key -n $Namespace `
  --dry-run=client -o yaml | kubectl apply -f -

Remove-Item -Recurse -Force $tmp
Write-Host "Created TLS secret '$SecretName' in namespace '$Namespace'."
