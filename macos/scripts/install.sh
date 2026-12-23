#!/usr/bin/env bash
set -euo pipefail

# Build, pair, and install Self-Control Buddy on an Apple Silicon (M4) Mac.
# Run from an Admin account:
#   sudo ./scripts/install.sh --server https://buddy.example.com --code ABCDEF [--name "M4 Mac"]

SERVER_URL=""
PAIR_CODE=""
DEVICE_NAME=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --server) SERVER_URL="$2"; shift 2 ;;
    --code) PAIR_CODE="$2"; shift 2 ;;
    --name) DEVICE_NAME="$2"; shift 2 ;;
    *) echo "Unknown flag: $1" >&2; exit 1 ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "Please run with sudo (needed to install /Library/LaunchDaemons and protect /etc/hosts)." >&2
  exit 1
fi

if [[ -z "$SERVER_URL" || -z "$PAIR_CODE" ]]; then
  echo "Usage: sudo ./scripts/install.sh --server <https://your-server> --code <6-CHAR-CODE> [--name \"M4 Mac\"]" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REAL_USER="${SUDO_USER:-$(stat -f %Su /dev/console)}"

echo "1/4 Building release binary with Swift Package Manager..."
su - "$REAL_USER" -c "cd '$MACOS_DIR' && swift build -c release"

BIN_SRC="$MACOS_DIR/.build/release/buddy-agent"
if [[ ! -f "$BIN_SRC" ]]; then
  echo "Build succeeded but binary not found at $BIN_SRC" >&2
  exit 1
fi

echo "2/4 Installing /usr/local/bin/buddy-agent (root-owned)..."
install -d /usr/local/bin
install -m 755 -o root -g wheel "$BIN_SRC" /usr/local/bin/buddy-agent
install -d -m 755 -o root -g wheel "/Library/Application Support/SelfControlBuddy"

echo "3/4 Pairing Mac with partner console..."
PAIR_ARGS=(--server "$SERVER_URL" --code "$PAIR_CODE")
if [[ -n "$DEVICE_NAME" ]]; then
  PAIR_ARGS+=(--name "$DEVICE_NAME")
fi
/usr/local/bin/buddy-agent pair "${PAIR_ARGS[@]}"

echo "4/4 Installing LaunchDaemon and LaunchAgent..."
install -m 644 -o root -g wheel "$MACOS_DIR/launchd/com.selfcontrolbuddy.daemon.plist" /Library/LaunchDaemons/com.selfcontrolbuddy.daemon.plist
install -m 644 -o root -g wheel "$MACOS_DIR/launchd/com.selfcontrolbuddy.session.plist" /Library/LaunchAgents/com.selfcontrolbuddy.session.plist

launchctl bootout system/com.selfcontrolbuddy.daemon >/dev/null 2>&1 || true
launchctl bootstrap system /Library/LaunchDaemons/com.selfcontrolbuddy.daemon.plist

USER_UID="$(id -u "$REAL_USER")"
launchctl bootout "gui/$USER_UID/com.selfcontrolbuddy.session" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$USER_UID" /Library/LaunchAgents/com.selfcontrolbuddy.session.plist

echo ""
echo "Done! Self-Control Buddy is installed and running in Eco Mode."
echo "Next steps:"
echo "  1. System Settings -> Privacy & Security -> Screen Recording: allow /usr/local/bin/buddy-agent"
echo "  2. (Recommended) Keep this Admin password with your partner and switch daily use to a Standard account."
echo "  3. Check status anytime with: sudo /usr/local/bin/buddy-agent status"
