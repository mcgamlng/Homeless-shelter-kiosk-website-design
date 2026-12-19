#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP_USER="${APP_USER:-${SUDO_USER:-}}"

if [[ -z "$APP_USER" || "$APP_USER" == "root" ]]; then
  APP_USER="$(stat -c "%U" "$PROJECT_DIR")"
fi

if [[ -z "$APP_USER" || "$APP_USER" == "root" ]]; then
  echo "Could not identify the Raspberry Pi desktop user for updates."
  echo "Run again with: sudo APP_USER=\$USER ./scripts/raspberry-pi/install-auto-update.sh"
  exit 1
fi

if ! command -v systemctl >/dev/null 2>&1; then
  echo "systemd is required for the automatic update timer."
  exit 1
fi

if ! command -v sudo >/dev/null 2>&1; then
  echo "sudo is required so the update can run as $APP_USER."
  exit 1
fi

sudo -H -u "$APP_USER" sudo -n true || {
  echo "Unattended updates require noninteractive sudo for the service user."
  exit 1
}
NODE_BIN="$(command -v node)"

sudo tee /etc/systemd/system/listening-house-auto-update.service >/dev/null <<SERVICE
[Unit]
Description=Listening House automatic GitHub update
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=$PROJECT_DIR
User=$APP_USER
Environment=GIT_TERMINAL_PROMPT=0
TimeoutStartSec=30min
ExecStart="$NODE_BIN" scripts/raspberry-pi/scheduled-check.mjs
SERVICE

sudo tee /etc/systemd/system/listening-house-auto-update.timer >/dev/null <<TIMER
[Unit]
Description=Check whether the two-week Listening House update is due

[Timer]
OnCalendar=Sun *-*-* 03:30:00
Persistent=true
RandomizedDelaySec=30min
Unit=listening-house-auto-update.service

[Install]
WantedBy=timers.target
TIMER

sudo systemctl daemon-reload
sudo systemctl enable listening-house-auto-update.timer
sudo systemctl restart listening-house-auto-update.timer
sudo systemctl is-active --quiet listening-house-auto-update.timer

echo "Installed Listening House automatic updater."
echo "It will check GitHub every other Sunday around 3:30 AM, with a small random delay."
echo "If the Raspberry Pi is off at that time, systemd will catch up on the next boot."
echo "Check it with: systemctl list-timers listening-house-auto-update.timer"
