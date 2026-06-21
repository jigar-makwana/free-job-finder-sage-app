param(
  [Parameter(Mandatory = $true)]
  [string[]]$DisplayName,

  [string]$OutputPath = "k8s/user-crawlers.local.yaml"
)

function Get-CrawlerSuffix([string]$Name) {
  $slug = [regex]::Replace($Name.ToLowerInvariant(), "[^a-z0-9]+", "-").Trim("-")
  if ([string]::IsNullOrWhiteSpace($slug)) {
    return "user"
  }
  if ($slug.Length -gt 50) {
    return $slug.Substring(0, 50).Trim("-")
  }
  return $slug
}

$documents = New-Object System.Collections.Generic.List[string]
$seen = @{}

foreach ($name in $DisplayName) {
  $cleanName = $name.Trim()
  if ([string]::IsNullOrWhiteSpace($cleanName)) {
    continue
  }
  $baseSuffix = Get-CrawlerSuffix $cleanName
  $suffix = $baseSuffix
  $counter = 2
  while ($seen.ContainsKey($suffix)) {
    $suffix = "$baseSuffix-$counter"
    $counter += 1
  }
  $seen[$suffix] = $true
  $deploymentName = "sage-crawler-$suffix"

  $documents.Add(@"
apiVersion: apps/v1
kind: Deployment
metadata:
  name: $deploymentName
  labels:
    app: $deploymentName
    crawler-owner: $suffix
spec:
  replicas: 1
  selector:
    matchLabels:
      app: $deploymentName
  template:
    metadata:
      labels:
        app: $deploymentName
        crawler-owner: $suffix
    spec:
      containers:
        - name: crawler
          image: sage-crawler:local
          imagePullPolicy: IfNotPresent
          ports:
            - containerPort: 4200
          resources:
            requests:
              memory: "512Mi"
              cpu: "100m"
            limits:
              memory: "1536Mi"
          startupProbe:
            httpGet:
              path: /health
              port: 4200
            periodSeconds: 5
            failureThreshold: 30
          readinessProbe:
            httpGet:
              path: /health
              port: 4200
            periodSeconds: 10
          livenessProbe:
            httpGet:
              path: /health
              port: 4200
            periodSeconds: 15
          env:
            - name: PORT
              value: "4200"
            - name: CRAWLER_OWNER_DISPLAY_NAME
              value: "$cleanName"
            - name: RENDER_JS
              value: "true"
            - name: BLOCK_PRIVATE_NETWORK_FETCHES
              valueFrom:
                secretKeyRef:
                  name: sage-secrets
                  key: BLOCK_PRIVATE_NETWORK_FETCHES
            - name: ADZUNA_APP_ID
              valueFrom:
                secretKeyRef:
                  name: sage-secrets
                  key: ADZUNA_APP_ID
                  optional: true
            - name: ADZUNA_APP_KEY
              valueFrom:
                secretKeyRef:
                  name: sage-secrets
                  key: ADZUNA_APP_KEY
                  optional: true
---
apiVersion: v1
kind: Service
metadata:
  name: $deploymentName
  labels:
    app: $deploymentName
    crawler-owner: $suffix
spec:
  selector:
    app: $deploymentName
  ports:
    - name: http
      port: 4200
      targetPort: 4200
"@)
}

$content = $documents -join "`n---`n"
Set-Content -LiteralPath $OutputPath -Value $content -NoNewline
Write-Output "wrote=$OutputPath count=$($documents.Count)"
