#!/bin/bash
# Safely insert the /dia-api/ proxy location into the live naturaldevs.com nginx
# config on the shared server. Backs up, inserts (idempotent), tests, reloads,
# and rolls back automatically if `nginx -t` fails. Does NOT touch other sites.
set -euo pipefail

SSH_KEY="/Users/shashanksrivastava/Documents/projects/sparky/avani/naturalkey.pem"
SERVER_USER="azureuser"
SERVER_HOST="98.70.32.0"
NGINX_CONF="/etc/nginx/sites-available/naturaldevs.com"

HERE="$(cd "$(dirname "$0")" && pwd)"
SSH="ssh -i $SSH_KEY -o StrictHostKeyChecking=no ${SERVER_USER}@${SERVER_HOST}"

echo "==> Uploading nginx block"
scp -i "$SSH_KEY" -o StrictHostKeyChecking=no "$HERE/nginx-dia-api.conf" "${SERVER_USER}@${SERVER_HOST}:/tmp/nginx-dia-api.conf"

echo "==> Inserting (idempotent), testing, reloading"
$SSH "NGINX_CONF='$NGINX_CONF' bash -s" <<'REMOTE'
set -e
BACKUP="${NGINX_CONF}.bak.$(date +%s)"
sudo cp "$NGINX_CONF" "$BACKUP"
echo "backup -> $BACKUP"

# Insert into the ONE naturaldevs HTTPS content server block (not the apex
# redirect, not any other vhost). Bails loudly if it can't identify exactly one.
sudo python3 - "$NGINX_CONF" /tmp/nginx-dia-api.conf <<'PY'
import re, sys
conf_path, block_path = sys.argv[1], sys.argv[2]
conf = open(conf_path).read()
if "/dia-api/" in conf:
    print("already present — no change"); sys.exit(0)
block = "".join(l for l in open(block_path) if not l.lstrip().startswith("#")).strip("\n")

# Enumerate top-level server { ... } blocks via brace matching.
spans, i = [], 0
for m in re.finditer(r'server\s*\{', conf):
    j = conf.index('{', m.start()); depth = 0; k = j
    while k < len(conf):
        if conf[k] == '{': depth += 1
        elif conf[k] == '}':
            depth -= 1
            if depth == 0:
                spans.append((m.start(), k + 1)); break
        k += 1

def is_target(body):
    https = re.search(r'listen[^;]*\b(\[::\]:)?443\b[^;]*\bssl\b', body) is not None
    named = 'naturaldevs.com' in body
    content = ('static/naturaldevs' in body) or ('try_files' in body)
    return https and named and content

cands = [(s, e) for (s, e) in spans if is_target(conf[s:e])]
if len(cands) != 1:
    print("ERROR: expected exactly 1 naturaldevs HTTPS content server block, found %d — refusing to guess" % len(cands))
    sys.exit(2)
s, e = cands[0]
close = conf.rfind('}', s, e)            # insert before that block's closing brace
new = conf[:close] + "\n" + block + "\n" + conf[close:]
open(conf_path, "w").write(new)
print("inserted /dia-api/ into the naturaldevs HTTPS content block")
PY

if ! sudo nginx -t; then
    echo "nginx -t FAILED — rolling back"
    sudo cp "$BACKUP" "$NGINX_CONF"
    exit 1
fi
sudo systemctl reload nginx
echo "nginx reloaded; verifying /dia-api/ actually answers"
sleep 1
if curl -fsS -o /dev/null https://www.naturaldevs.com/dia-api/health; then
    echo "dia-api health OK"
else
    echo "dia-api/health did NOT return 200 — rolling back nginx (wrong block or backend down)"
    sudo cp "$BACKUP" "$NGINX_CONF"
    sudo nginx -t && sudo systemctl reload nginx
    exit 1
fi
REMOTE

echo ""
echo "==> /dia-api/ is live. Test: curl https://www.naturaldevs.com/dia-api/health"
