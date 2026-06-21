# Post-deploy integration smoke for the smart-search tick.
#
# Runs the tick self-check (the REAL review-selection query + the pre-filter UPDATEs)
# against the LIVE schema with a no-op scope. Postgres validates every column / CTE
# reference at parse time, so a regression like the 2026-06-07 `description`-missing-
# from-CTE bug (which silently stalled the tick ~15.7h) fails here loudly.
#
# Run this after every API deploy:  .\k8s\smoke-tick.ps1
#   exit 0 = tick SQL validates against the live schema (safe)
#   exit 1 = column/CTE regression - do NOT trust the deploy
#
# (The API also runs this same check automatically at startup and logs
#  smart_search.selfcheck_failed if it fails - this script is the explicit gate.)

$ErrorActionPreference = "Stop"
Write-Host "Running smart-search tick self-check against the deployed API..."

# Base64-encode the probe so no quotes have to survive the PowerShell -> kubectl -> node
# argument boundary (PS 5.1 mangles embedded double quotes for native commands).
$js = @'
const t = process.env.CRAWLER_CRON_TOKEN;
fetch("http://localhost:4000/api/internal/smart-search/selfcheck", {
  method: "POST",
  headers: { "x-crawler-cron-token": t, "content-type": "application/json" },
  body: "{}"
}).then(async (r) => {
  const j = await r.json();
  console.log(JSON.stringify(j));
  process.exit(j.ok ? 0 : 1);
}).catch((e) => { console.error("smoke error:", e.message); process.exit(2); });
'@
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($js))

kubectl exec deploy/sage-api -- node -e "eval(Buffer.from('$b64','base64').toString('utf8'))"
$code = $LASTEXITCODE

if ($code -eq 0) {
  Write-Host "SMOKE PASS - tick SQL validates against the live schema." -ForegroundColor Green
} else {
  Write-Host "SMOKE FAIL (exit $code) - tick SQL regression; do NOT trust this deploy." -ForegroundColor Red
}
exit $code
