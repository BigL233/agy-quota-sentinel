#!/usr/bin/env bash
set -euo pipefail

# One-click Ubuntu 22.04/24.04 VPS installer for AGY Quota Sentinel v2
INSTALL_DIR="/opt/agy-sentinel"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "=== [1/5] Installing Node.js 22 LTS (if needed) ==="
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 22 ]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq curl ca-certificates gnupg
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y -qq nodejs
fi
echo "Node version: $(node -v)"

echo "=== [2/5] Installing official Antigravity CLI (agy) ==="
if [ ! -x "/root/.local/bin/agy" ] && ! command -v agy >/dev/null 2>&1; then
  curl -fsSL https://antigravity.google/cli/install.sh | bash
fi
if [ -x "/root/.local/bin/agy" ]; then
  ln -sf /root/.local/bin/agy /usr/local/bin/agy
fi
echo "agy version: $(agy --version)"

echo "=== [3/5] Syncing Sentinel files to ${INSTALL_DIR} ==="
mkdir -p "${INSTALL_DIR}/server/public" "${INSTALL_DIR}/deploy" "${INSTALL_DIR}/data"
cp "${SCRIPT_DIR}/package.json" "${INSTALL_DIR}/"
cp "${SCRIPT_DIR}/README.md" "${INSTALL_DIR}/"
cp -r "${SCRIPT_DIR}/server/"* "${INSTALL_DIR}/server/"
cp "${SCRIPT_DIR}/deploy/agy-sentinel.service" "${INSTALL_DIR}/deploy/"

if [ ! -f "${INSTALL_DIR}/config.json" ]; then
  TOKEN="ags_$(node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))")"
  cat > "${INSTALL_DIR}/config.json" <<EOF
{
  "host": "0.0.0.0",
  "port": 8788,
  "apiToken": "${TOKEN}",
  "pollIntervalSeconds": 60,
  "dropThresholdPercent": 0.05,
  "leaseTtlSeconds": 90,
  "settlementGraceSeconds": 30,
  "pendingConfirmSeconds": 45,
  "armed": false,
  "agyPath": "/root/.local/bin/agy",
  "notifications": {
    "toast": false,
    "modalDialog": false,
    "sound": false,
    "discordWebhook": "",
    "barkUrl": "",
    "serverChanKey": "",
    "feishuWebhook": "",
    "dingtalkWebhook": "",
    "telegramBotToken": "",
    "telegramChatId": "",
    "customWebhook": ""
  }
}
EOF
  echo "Generated fresh config.json with API Token: ${TOKEN}"
fi

echo "=== [4/5] Enabling systemd service ==="
cp "${INSTALL_DIR}/deploy/agy-sentinel.service" /etc/systemd/system/agy-sentinel.service
systemctl daemon-reload
systemctl enable agy-sentinel
systemctl restart agy-sentinel

echo "=== [5/5] Done! ==="
echo "Next step (first time only): sign in to Google Antigravity on this VPS:"
echo "  agy login --no-browser"
echo "  systemctl restart agy-sentinel"
echo "Dashboard: http://<YOUR_VPS_IP>:8788"
