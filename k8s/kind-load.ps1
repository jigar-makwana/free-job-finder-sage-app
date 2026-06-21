param(
  [string]$ClusterName = "sage"
)

$images = @(
  "sage-api:local",
  "sage-app:local",
  "sage-ai-gateway:local",
  "sage-crawler:local"
)

foreach ($image in $images) {
  Write-Host "Loading $image into Kind cluster $ClusterName"
  kind load docker-image $image --name $ClusterName
}
