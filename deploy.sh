#!/bin/bash
# One-shot deploy for Dia: backend → nginx /dia-api/ proxy → landing page.
#
# Prerequisites:
#   - backend/deploy/secrets.env exists (copy from backend/.env.example /
#     backend/deploy/secrets.env.example and fill in real values). It is
#     gitignored and never committed.
#   - SSH access to the host configured in backend/deploy/*.sh.
#
# Usage:  ./deploy.sh
#
# Each step is idempotent (the nginx installer no-ops if already present), so
# this is safe to re-run.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE/backend/deploy"

echo "==> [1/3] Backend (FastAPI service + digest timer)"
./deploy-backend.sh

echo ""
echo "==> [2/3] nginx /dia-api/ reverse-proxy"
./install-nginx-dia.sh

echo ""
echo "==> [3/3] Landing page + journal"
./deploy-landing.sh

echo ""
echo "==> Done."
echo "    API:     https://www.naturaldevs.com/dia-api"
echo "    Landing: https://www.naturaldevs.com/dia-reader/"
