#!/usr/bin/env bash
set -euo pipefail

# Ubuntu/Debian VPS installer for market-monitor (systemd, Node.js 22)
INSTALL_DIR="/opt/market-monitor"
SERVICE_USER="monitor"

echo "[1/5] Checking Node.js >= 20..."
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v\([0-9]*\).*/\1/')" -lt 20 ]; then
  echo "Installing Node.js 22 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

echo "[2/5] Creating service user & directory..."
id -u "${SERVICE_USER}" >/dev/null 2>&1 || sudo useradd -r -s /bin/false -m "${SERVICE_USER}"
sudo mkdir -p "${INSTALL_DIR}" "${INSTALL_DIR}/data"

echo "[3/5] Copying files to ${INSTALL_DIR}..."
sudo cp -r package.json config src "${INSTALL_DIR}/"
if [ ! -f "${INSTALL_DIR}/.env" ]; then
  sudo cp .env.example "${INSTALL_DIR}/.env"
  sudo chmod 600 "${INSTALL_DIR}/.env"
  echo "Created ${INSTALL_DIR}/.env — edit it with your tokens before starting!"
fi
sudo chown -R "${SERVICE_USER}:${SERVICE_USER}" "${INSTALL_DIR}"

echo "[4/5] Installing production dependencies..."
sudo -u "${SERVICE_USER}" npm --prefix "${INSTALL_DIR}" install --omit=dev --no-audit --no-fund

echo "[5/5] Installing systemd unit..."
sudo cp deploy/market-monitor.service /etc/systemd/system/market-monitor.service
sudo systemctl daemon-reload
sudo systemctl enable market-monitor

echo ""
echo "Done! Next steps:"
echo "  1. Edit secrets:   sudo nano ${INSTALL_DIR}/.env"
echo "  2. Test alerts:    sudo -u ${SERVICE_USER} node ${INSTALL_DIR}/src/index.mjs --test-notify"
echo "  3. Start daemon:   sudo systemctl start market-monitor"
echo "  4. Follow logs:    sudo journalctl -u market-monitor -f"
