param(
  [string]$Namespace = "default",
  [bool]$RestartDeployments = $true
)

Write-Host "Applying manifests to namespace $Namespace"
kubectl apply -n $Namespace -f secrets.yaml
kubectl apply -n $Namespace -f postgres-pvc.yaml
kubectl apply -n $Namespace -f postgres-deployment.yaml
kubectl apply -n $Namespace -f postgres-service.yaml
kubectl apply -n $Namespace -f ai-gateway-deployment.yaml
kubectl apply -n $Namespace -f ai-gateway-service.yaml
kubectl apply -n $Namespace -f job-crawler-deployment.yaml
kubectl apply -n $Namespace -f job-crawler-service.yaml
kubectl apply -n $Namespace -f crawler-cronjob.yaml
kubectl apply -n $Namespace -f prefilter-cronjob.yaml
kubectl apply -n $Namespace -f smart-search-cronjob.yaml
kubectl apply -n $Namespace -f matched-retention-cronjob.yaml
kubectl apply -n $Namespace -f api-deployment.yaml
kubectl apply -n $Namespace -f api-service.yaml
kubectl apply -n $Namespace -f app-deployment.yaml
kubectl apply -n $Namespace -f app-service.yaml

if ($RestartDeployments) {
  $deployments = @(
    "sage-ai-gateway",
    "sage-crawler",
    "sage-api",
    "sage-app"
  )

  foreach ($deployment in $deployments) {
    Write-Host "Restarting deployment/$deployment to pick up refreshed :local image"
    kubectl rollout restart -n $Namespace deployment/$deployment
    kubectl rollout status -n $Namespace deployment/$deployment --timeout=120s
  }
}
