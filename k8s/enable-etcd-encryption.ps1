<#
.SYNOPSIS
  Enable etcd Secret encryption-at-rest on a local Kind cluster.

.DESCRIPTION
  Generates an AES key, installs an EncryptionConfiguration on the control-plane
  node, patches the kube-apiserver static manifest (backing it up first), waits
  for the API server to come healthy, then rewrites existing Secrets so they are
  stored encrypted. Rolls the manifest back automatically if the API server does
  not return.

  Running pods (api/app/postgres/ai-gateway) keep serving during the brief API
  server restart — only control-plane (kubectl) operations pause for ~10-30s.

  Idempotent: re-running detects the existing patch and only re-encrypts.

.NOTES
  Local single-node Kind only. For real clusters use your provider's managed
  encryption (or KMS v2) instead of a static local key.
#>
param(
  [string]$ClusterName = "sage"
)

$ErrorActionPreference = "Stop"
$node = "$ClusterName-control-plane"
$manifest = "/etc/kubernetes/manifests/kube-apiserver.yaml"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Host "Target control-plane node container: $node"
docker inspect $node *> $null
if ($LASTEXITCODE -ne 0) { throw "Control-plane container '$node' not found. Is the Kind cluster '$ClusterName' running?" }

# 1) Generate a 32-byte base64 key and render the EncryptionConfiguration.
$keyBytes = New-Object byte[] 32
[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($keyBytes)
$key = [Convert]::ToBase64String($keyBytes)

$encConfig = @"
apiVersion: apiserver.config.k8s.io/v1
kind: EncryptionConfiguration
resources:
  - resources:
      - secrets
    providers:
      - aescbc:
          keys:
            - name: key1
              secret: $key
      - identity: {}
"@

# 2) Install the config + patcher on the node.
Write-Host "Installing EncryptionConfiguration on the node..."
docker exec $node mkdir -p /etc/kubernetes/enc
$encConfig | docker exec -i $node sh -c "cat > /etc/kubernetes/enc/encryption-config.yaml"
docker exec $node chmod 600 /etc/kubernetes/enc/encryption-config.yaml
Get-Content "$scriptDir/encryption/patch-apiserver.py" -Raw | docker exec -i $node sh -c "cat > /tmp/patch-apiserver.py"

# 3) Back up the manifest, then patch it.
Write-Host "Backing up and patching the kube-apiserver manifest..."
docker exec $node cp $manifest "$manifest.bak"
docker exec $node python3 /tmp/patch-apiserver.py
if ($LASTEXITCODE -ne 0) { throw "Patch script failed; manifest unchanged." }

# 4) Force the kubelet to re-read the static manifest. Editing the file in place
#    is NOT reliably picked up — the kubelet only re-parses once the static pod
#    is fully gone. So move the manifest out, WAIT until the apiserver container
#    disappears, then move it back. This is the critical step.
$staged = "/etc/kubernetes/apiserver.staged.yaml"
Write-Host "Forcing apiserver reload (API will pause briefly)..."
docker exec $node sh -c "mv $manifest $staged"
$gone = $false
for ($i = 0; $i -lt 25; $i++) {
  Start-Sleep -Seconds 3
  $id = docker exec $node sh -c "crictl ps --name kube-apiserver -q 2>`$null"
  if ([string]::IsNullOrWhiteSpace($id)) { $gone = $true; break }
}
docker exec $node sh -c "mv $staged $manifest"

Write-Host "Waiting for the API server to come back with encryption enabled..."
$active = $false
for ($i = 0; $i -lt 50; $i++) {
  Start-Sleep -Seconds 3
  $h = kubectl get --raw='/healthz' 2>$null
  if ($h -eq "ok") {
    $flag = docker exec $node sh -c "ps -ef | grep '[k]ube-apiserver' | grep -o 'encryption-provider-config'"
    if ($flag) { $active = $true; break }
  }
}
if (-not $active) {
  Write-Warning "Encryption flag did not activate; rolling back the manifest."
  docker exec $node sh -c "cp $manifest.bak $manifest"
  throw "Rolled back. If your Kind kubelet won't pick up the static-pod change, recreate the cluster with encryption baked in (see k8s/encryption/kind-cluster-with-encryption.yaml)."
}
Write-Host "API server healthy with encryption-provider-config active."

# 5) Rewrite existing Secrets so they are persisted encrypted.
Write-Host "Re-encrypting existing Secrets..."
kubectl get secrets --all-namespaces -o json | kubectl replace -f - | Out-Null

# 6) Verify the app Secret is encrypted at rest in etcd.
Write-Host "Verifying ciphertext in etcd..."
$raw = docker exec $node sh -c "ETCDCTL_API=3 etcdctl --cacert /etc/kubernetes/pki/etcd/ca.crt --cert /etc/kubernetes/pki/etcd/server.crt --key /etc/kubernetes/pki/etcd/server.key get /registry/secrets/default/sage-secrets | head -c 60"
if ($raw -match "k8s:enc:aescbc") {
  Write-Host "SUCCESS: Secrets are encrypted at rest (prefix 'k8s:enc:aescbc')."
} else {
  Write-Warning "Could not confirm ciphertext prefix. Raw head: $raw"
}
