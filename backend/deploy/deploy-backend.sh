#!/bin/bash
# Deploy the Dia FastAPI backend to the shared Azure VM (same box as pictinder /
# naturaldevs / upwise). SSH + rsync + systemd, modeled on pictinder's deploy.
#
#   ./deploy-backend.sh
#
# Secrets come from deploy/secrets.env (gitignored). The server .env is written
# fresh each deploy and never rsync'd.
set -euo pipefail

SSH_KEY="/Users/shashanksrivastava/Documents/projects/sparky/avani/naturalkey.pem"
SERVER_USER="azureuser"
SERVER_HOST="98.70.32.0"
REMOTE_DIR="/home/azureuser/projects/dia/backend"
SERVICE_NAME="dia-backend"
PORT="4130"

HERE="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="$(cd "$HERE/.." && pwd)"
SECRETS="$HERE/secrets.env"
SSH="ssh -i $SSH_KEY -o StrictHostKeyChecking=no ${SERVER_USER}@${SERVER_HOST}"

[ -f "$SSH_KEY" ] || { echo "ERROR: SSH key not found: $SSH_KEY"; exit 1; }
[ -f "$SECRETS" ] || { echo "ERROR: secrets file not found: $SECRETS (copy secrets.env.example)"; exit 1; }
# Local secrets must not be group/other-readable.
chmod 600 "$SECRETS"

echo "==> Ensuring remote dir + python venv tooling"
$SSH "mkdir -p $REMOTE_DIR && (command -v python3 >/dev/null || (sudo apt-get update -qq && sudo apt-get install -y -qq python3)) && (python3 -m venv --help >/dev/null 2>&1 || sudo apt-get install -y -qq python3-venv)"

echo "==> Syncing backend source"
rsync -avz --delete \
  --exclude='.venv' \
  --exclude='__pycache__' \
  --exclude='*.pyc' \
  --exclude='dia.db' --exclude='dia.db-wal' --exclude='dia.db-shm' \
  --exclude='.env' \
  --exclude='deploy/secrets.env' \
  -e "ssh -i $SSH_KEY -o StrictHostKeyChecking=no" \
  "$BACKEND_DIR/" \
  "${SERVER_USER}@${SERVER_HOST}:${REMOTE_DIR}/"

echo "==> Writing server .env (secrets + runtime config)"
TMP_ENV="$(mktemp)"
cat "$SECRETS" > "$TMP_ENV"
cat >> "$TMP_ENV" <<EOF

# --- written by deploy-backend.sh ---
PORT=$PORT
DIA_DB_PATH=$REMOTE_DIR/dia.db
DIA_HTTP_REFERER=https://www.naturaldevs.com/dia-reader
DIA_X_TITLE=Dia Reader
CORS_ORIGINS=https://www.naturaldevs.com,https://naturaldevs.com
EOF
scp -i "$SSH_KEY" -o StrictHostKeyChecking=no "$TMP_ENV" "${SERVER_USER}@${SERVER_HOST}:${REMOTE_DIR}/.env"
rm -f "$TMP_ENV"
# Lock down the live .env immediately (before the multi-minute pip install window).
$SSH "chmod 600 ${REMOTE_DIR}/.env && chmod 700 ${REMOTE_DIR}"

echo "==> Installing deps + (re)starting systemd service"
$SSH "PORT='$PORT' SERVICE_NAME='$SERVICE_NAME' REMOTE_DIR='$REMOTE_DIR' SERVER_USER='$SERVER_USER' bash -s" <<'REMOTE'
set -e
umask 077
cd "$REMOTE_DIR"
chmod 600 .env || true

# Stop our own service first, then refuse to claim the port if something ELSE holds it.
sudo systemctl stop ${SERVICE_NAME} 2>/dev/null || true
OWNER=$(sudo ss -ltnpH "( sport = :${PORT} )" 2>/dev/null || true)
if [ -n "$OWNER" ] && ! echo "$OWNER" | grep -q 'uvicorn\|dia-backend'; then
  echo "ERROR: port ${PORT} already in use by another service: $OWNER"; exit 1
fi

python3 -m venv .venv
./.venv/bin/pip install -q --upgrade pip
./.venv/bin/pip install -q -r requirements.txt

sudo tee /etc/systemd/system/${SERVICE_NAME}.service > /dev/null <<UNIT
[Unit]
Description=Dia Backend (FastAPI)
After=network.target

[Service]
Type=simple
User=${SERVER_USER}
WorkingDirectory=${REMOTE_DIR}
ExecStart=${REMOTE_DIR}/.venv/bin/uvicorn main:app --host 127.0.0.1 --port ${PORT}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

sudo systemctl daemon-reload
sudo systemctl enable ${SERVICE_NAME}
sudo systemctl restart ${SERVICE_NAME}

# Daily digest: hourly timer running digest.py (each run emails users whose
# local time is the digest hour). digest.py also prunes content past retention.
sudo tee /etc/systemd/system/dia-digest.service > /dev/null <<UNIT
[Unit]
Description=Dia daily digest pass
After=network.target

[Service]
Type=oneshot
User=${SERVER_USER}
WorkingDirectory=${REMOTE_DIR}
ExecStart=${REMOTE_DIR}/.venv/bin/python digest.py
UNIT

sudo tee /etc/systemd/system/dia-digest.timer > /dev/null <<UNIT
[Unit]
Description=Run Dia digest hourly

[Timer]
OnCalendar=*-*-* *:05:00
Persistent=true

[Install]
WantedBy=timers.target
UNIT

sudo systemctl daemon-reload
sudo systemctl enable dia-digest.timer
sudo systemctl restart dia-digest.timer

sleep 2
echo "--- health check ---"
curl -fsS http://127.0.0.1:${PORT}/health && echo " OK" || (echo "HEALTH FAILED"; sudo journalctl -u ${SERVICE_NAME} -n 30 --no-pager; exit 1)
REMOTE

echo ""
echo "==> Backend deployed on 127.0.0.1:$PORT"
echo "    Add the nginx /dia-api/ location (see deploy/nginx-dia-api.conf), then:"
echo "    Public base URL will be https://www.naturaldevs.com/dia-api"
