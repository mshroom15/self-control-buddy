#!/usr/bin/env bash
set -euo pipefail

# Safely uninstall Self-Control Buddy using a partner-issued one-time release code.
# Usage: sudo ./scripts/uninstall.sh --release-code AB12CD-9XY

RELEASE_CODE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --release-code) RELEASE_CODE="$2"; shift 2 ;;
    *) echo "Unknown flag: $1" >&2; exit 1 ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "Please run with sudo." >&2
  exit 1
fi

if [[ -z "$RELEASE_CODE" ]]; then
  echo "Usage: sudo ./scripts/uninstall.sh --release-code <PARTNER-RELEASE-CODE>" >&2
  exit 1
fi

if [[ -x /usr/local/bin/buddy-agent ]]; then
  /usr/local/bin/buddy-agent verify-release --release-code "$RELEASE_CODE"
else
  echo "buddy-agent binary missing; please restore /etc/hosts manually." >&2
  exit 1
fi

REAL_USER="${SUDO_USER:-$(stat -f %Su /dev/console)}"
USER_UID="$(id -u "$REAL_USER")"

launchctl bootout system/com.selfcontrolbuddy.daemon >/dev/null 2>&1 || true
launchctl bootout "gui/$USER_UID/com.selfcontrolbuddy.session" >/dev/null 2>&1 || true

rm -f /Library/LaunchDaemons/com.selfcontrolbuddy.daemon.plist
rm -f /Library/LaunchAgents/com.selfcontrolbuddy.session.plist
rm -f /usr/local/bin/buddy-agent
rm -f /var/run/selfcontrolbuddy.sock
rm -rf "/Library/Application Support/SelfControlBuddy"

echo "Self-Control Buddy cleanly uninstalled and /etc/hosts restored."
