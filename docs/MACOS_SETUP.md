# M4 Mac Agent Setup (Phase 2)

The macOS agent is a single lightweight native **Swift** binary (`buddy-agent`) targeting **macOS 14+ (Sonoma / Sequoia)** on Apple Silicon (M4 Mac). It plugs directly into the exact same backend server and partner dashboard as your Honor phone and Samsung tablet.

## How It Stays Low-Battery & Hard to Bypass

It runs as two tiny cooperating processes from one binary:

1. **Root `LaunchDaemon` (`buddy-agent daemon`)**
   - Stored in `/Library/LaunchDaemons/` with config/token locked to `root` (`chmod 600`) under `/Library/Application Support/SelfControlBuddy/`.
   - Blocks websites system-wide using a managed `/etc/hosts` block (`0.0.0.0` + `::` for IPv4/IPv6) — **zero background CPU and zero battery drain**.
   - Handles **Eco Mode** scheduled batch syncs (default every 45 min, respects Wi-Fi-only toggle) and opens a short-lived **Active Mode** WebSocket only while your friend is checking in (auto-reverts to Eco).
2. **GUI `LaunchAgent` (`buddy-agent session`)**
   - Uses event-driven `NSWorkspace.didActivateApplicationNotification` (no busy polling loop!) to track app durations, terminate blocked/over-limit apps by bundle ID, and inspect active browser tab URLs only when a browser is frontmost.
   - Displays a multi-display full-screen lockout overlay on remote lock (plus `pmset displaysleepnow`).
   - Captures **on-demand JPEG snapshots** using macOS 14+ `ScreenCaptureKit` (`SCScreenshotManager`) — zero idle battery cost.

## Prerequisites

- macOS 14+ (Sonoma / Sequoia) on M4 Mac
- Xcode Command Line Tools (`xcode-select --install`)

## 1. Pair & Install

1. On your friend's web dashboard, click **+ Pair**, choose **macOS (Phase 2)**, enter a name (e.g. `M4 Mac`), and copy the 6-character pairing code.
2. On your Mac (from an **Admin** account), run:

```bash
cd macos
chmod +x scripts/install.sh scripts/uninstall.sh
sudo ./scripts/install.sh --server https://your-server.example.com --code ABC123 --name "M4 Mac"
```

## 2. Grant macOS Privacy Permissions

- **Screen Recording** (for on-demand snapshots):
  **System Settings → Privacy & Security → Screen & System Audio Recording** → enable `/usr/local/bin/buddy-agent`.
- **Automation** (for reading active Safari / Chrome / Arc / Brave / Edge tab URLs):
  macOS will prompt automatically the first time a supported browser is frontmost — click **Allow**.

> **Note:** Website blocking works system-wide even without Automation permissions because `/etc/hosts` blocks domains across every browser and app.

## 3. Recommended Anti-Bypass Setup (Standard Account)

For genuine accountability on macOS (so you can't unload the daemon or edit `/etc/hosts` yourself):
1. Create a separate **Admin account** and give its password only to your accountability partner.
2. Change your daily account to **Standard** in **System Settings → Users & Groups**.
3. The dashboard's **Device Health** checklist confirms whether **Standard Account Guard** is active.

## 4. Check Status or Uninstall

Check local status:
```bash
sudo /usr/local/bin/buddy-agent status
```

To uninstall safely, ask your friend to click **Settings → Generate release code** on the web dashboard, then run:
```bash
sudo ./scripts/uninstall.sh --release-code AB12CD-9XY
```

This verifies the one-time release code with the server, restores `/etc/hosts`, stops both launchd jobs, and removes the binary and state files.
