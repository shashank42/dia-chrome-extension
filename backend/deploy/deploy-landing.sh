#!/bin/bash
# Deploy the Dia landing page to the naturaldevs.com static root so it serves at
# https://www.naturaldevs.com/dia-reader/ (no nginx change needed — the existing
# `location /` try_files already serves this subfolder).
set -euo pipefail

SSH_KEY="/Users/shashanksrivastava/Documents/projects/sparky/avani/naturalkey.pem"
SERVER_USER="azureuser"
SERVER_HOST="98.70.32.0"
STATIC_ROOT="/home/azureuser/alertbox-backend/static/naturaldevs"

HERE="$(cd "$(dirname "$0")" && pwd)"
LOCAL_LANDING="$(cd "$HERE/../../landing/dia-reader" && pwd)"

[ -f "$SSH_KEY" ] || { echo "ERROR: SSH key not found: $SSH_KEY"; exit 1; }
[ -d "$LOCAL_LANDING" ] || { echo "ERROR: landing dir not found: $LOCAL_LANDING"; exit 1; }

echo "==> Ensuring remote landing dir"
ssh -i "$SSH_KEY" -o StrictHostKeyChecking=no "${SERVER_USER}@${SERVER_HOST}" "mkdir -p ${STATIC_ROOT}/dia-reader"

echo "==> Syncing landing page -> ${STATIC_ROOT}/dia-reader/"
rsync -avz --delete \
  -e "ssh -i $SSH_KEY -o StrictHostKeyChecking=no" \
  "$LOCAL_LANDING/" \
  "${SERVER_USER}@${SERVER_HOST}:${STATIC_ROOT}/dia-reader/"

echo "==> Done. Live at https://www.naturaldevs.com/dia-reader/"
