Write-Host "Starting free Cloudflare quick tunnel to local app..."
docker run --rm -it cloudflare/cloudflared:latest tunnel --url http://host.docker.internal:4000
