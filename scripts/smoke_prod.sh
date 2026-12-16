#!/usr/bin/env bash
set -euo pipefail

# Smoke test for VIGIL-AI production/compose stack (health -> register/login -> simulate outage -> approve)
# Usage: BASE_URL=http://localhost ./scripts/smoke_prod.sh

BASE_URL="${BASE_URL:-http://localhost}"
EMAIL="${SMOKE_EMAIL:-smoke-$(date +%s)@vigil.local}"
PASSWORD="${SMOKE_PASSWORD:-SmokeTestPass123!}"

echo "1) Checking backend health at ${BASE_URL}/api/health..."
curl -fsS "${BASE_URL}/api/health" | tee /tmp/vigil_smoke_health.json
echo ""

echo "2) Registering smoke test user (${EMAIL})..."
TOKEN=$(curl -fsS -X POST "${BASE_URL}/api/auth/register" \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"${EMAIL}\",\"password\":\"${PASSWORD}\",\"name\":\"Smoke Test\"}" \
  | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(d.accessToken || d.token || '')")

if [ -z "${TOKEN}" ]; then
  echo "Registration did not return a token; attempting login..."
  TOKEN=$(curl -fsS -X POST "${BASE_URL}/api/auth/login" \
    -H "Content-Type: application/json" \
    -d "{\"email\":\"${EMAIL}\",\"password\":\"${PASSWORD}\"}" \
    | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(d.accessToken || d.token || '')")
fi

echo "3) Triggering outage simulation (requires ENABLE_DEMO=true in non-prod)..."
SIM_JSON=$(curl -fsS -X POST "${BASE_URL}/api/ai/simulate-outage" \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"scenario":"checkout_db_cascade"}')
echo "${SIM_JSON}" > /tmp/vigil_smoke_sim.json
INV_ID=$(node -e "const d=JSON.parse(require('fs').readFileSync('/tmp/vigil_smoke_sim.json','utf8')); process.stdout.write(d.investigation?.id || '')")
echo "Created investigation: ${INV_ID}"

echo "4) Approving investigation ${INV_ID}..."
curl -fsS -X POST "${BASE_URL}/api/ai/investigations/${INV_ID}/approve" \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"decision":"approved","comment":"Smoke test approval"}' \
  | tee /tmp/vigil_smoke_approve.json
echo ""
echo "Smoke test completed successfully."
