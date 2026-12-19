# Listening House Raspberry Pi handoff

## Update the existing kiosk

Run during a quiet period. The app restarts briefly. Use the Pi account that owns the installed project. The command expects the running listening-house.service, a main branch Git checkout, Node.js, npm and internet access. It never runs a live reset. It enables unattended updates. For a manual-only installation, omit the timer installation and timer verification lines.

~~~bash
(
  set -e
  dir="$(systemctl show listening-house.service -p WorkingDirectory --value)"
  test -n "$dir" && test -d "$dir" || { echo "Kiosk service directory missing"; exit 1; }
  cd "$dir"
  test "$(git branch --show-current)" = main || { echo "Expected main branch"; exit 1; }
  git pull --ff-only origin main
  node scripts/raspberry-pi/check-update.mjs
  sudo bash scripts/raspberry-pi/install-auto-update.sh
  systemctl is-enabled listening-house-auto-update.timer
  systemctl is-active listening-house-auto-update.timer
  systemctl list-timers --all listening-house-auto-update.timer
  git log -1 --oneline
)
~~~

The updater verifies the open database and makes a private SQLite backup in the user home directory before installing dependencies and running tests. Record the printed backup location and protect it like live guest data. Scheduled data deletion, insufficient privileges or an unverified database can stop the update. Resolve any error before continuing. The command updates the kiosk application only. A Pi reboot is unnecessary.

## Confirm before reopening

1. Refresh the kiosk and TV. On the Pi, open http://127.0.0.1:3000/dashboard and sign in with the existing staff PIN.
2. In Activity customization, use Edit an activity to check Showers and Beds. Verify simultaneous capacity, daily limits, service windows and workday hours. Save only intended changes.
3. In Excel spreadsheets, choose the report date and export to a staff-controlled device. Check the counts and secure the file.
4. In IT tools, choose Automatic updates and Refresh status. Confirm On and enabled. The timer wakes weekly on Sunday around 3:30 to 4 AM local time. After a successful check it skips the intervening week. A missed run can occur after startup. The first successful check runs a full deployment even if the version is unchanged.
5. Sign out. Keep the guest screen on /kiosk and the public display on /tv. Avoid Load demo guests on the production system because it clears the active list and adds sample records to reports.

## If something fails

Keep the backup. Do not reset the database or reinstall the Pi. Check the service and timer locally. Redact private information before sharing logs.

~~~bash
systemctl status listening-house.service --no-pager
journalctl -u listening-house.service -n 40 --no-pager
journalctl -u listening-house-auto-update.service -n 40 --no-pager
~~~
