# Self-Control Buddy

A **battery-first, friend-controlled accountability system** built for an Honor Android phone, a Samsung Android tablet, and a planned M4 Mac agent — managed by your accountability partner from any browser on their MacBook.

Unlike local blockers (e.g., StayFree) that are easy to turn off yourself, **only your friend's account** can unlock apps, unblock websites, lift a remote device lock, or generate a one-time emergency release code.

## Key Features

- **Partner Web Console (`server/public/`)**: Clean browser dashboard for your friend's MacBook showing daily screen time, 7-day trend, top apps, browsing history, tamper alerts, and instant controls.
- **Battery-First Power Modes (`Eco` ↔ `Active`)**:
  - **Eco Mode (default):** No open WebSocket, no constant polling, no screen captures. Enforces cached app & domain rules locally and uploads batched usage logs via Android `WorkManager` every 15–120 minutes (default 45 min, optional Wi-Fi-only).
  - **Active Mode:** Friend toggles Active Mode when checking in (10 / 15 / 30 / 60 min). Opens a short-lived WebSocket for live foreground status, instant locks, and on-demand snapshots — **auto-reverts to Eco Mode** when the timer expires so battery is never drained accidentally.
  - **Optional FCM silent push wake-up:** Lets urgent commands wake a device in Eco Mode immediately without keeping any polling loop alive.
- **App & Website Blocking**: Block/unblock apps by package name, set daily time limits, apply quick presets (*Block Social*, *Block Video*), and block domains system-wide via a lightweight local **DNS-only `VpnService`** + browser URL checks.
- **On-Demand Screen Snapshots**: Uses Android 11+ `AccessibilityService.takeScreenshot()` — zero idle battery cost and no repeated system capture prompts.
- **Remote Device Lockout**: Full-screen non-dismissable lock overlay + `DevicePolicyManager.lockNow()` with custom partner message.
- **Honor MagicOS & Samsung One UI Support**: Built-in background-settings helper and tamper alerts if Accessibility, Usage Access, or battery exemptions get turned off.

## Repository Layout

```
self-control-buddy/
├── server/          # Node.js 22 + SQLite backend + Partner Web Dashboard
│   ├── src/         # REST API, auth, WebSocket hub, optional FCM v1 sender
│   └── public/      # Zero-build HTML/CSS/JS dashboard for friend's MacBook
├── android/         # Native Kotlin Android Agent (Honor & Samsung)
├── macos/           # Native Swift macOS Agent (M4 Mac — LaunchDaemon + GUI helper)
└── docs/
    ├── ANDROID_SETUP.md   # Building, Honor/Samsung settings, Device Owner, FCM
    ├── MACOS_SETUP.md     # Building, installing, permissions & anti-bypass on M4 Mac
    └── MACOS_PLAN.md      # Architecture notes for macOS agent
```

## Quick Start (Backend + Partner Dashboard)

Requires **Node.js 22+** (uses built-in `node:sqlite`, no native database install required).

```bash
cd server
cp .env.example .env
npm install
npm run seed   # Optional: adds demo Honor Phone + Samsung Tablet data
npm start
```

Open `http://localhost:4310` in a browser:
- On a fresh database, you'll be prompted to create the **partner controller account**.
- If you ran `npm run seed`, demo credentials are `partner@example.com` / `buddy-demo-123`.

> **Sharing over the internet with your friend:** Put the server behind HTTPS using a free reverse proxy or tunnel (e.g., Tailscale, Cloudflare Tunnel, or Caddy on a cheap VPS) and update the Server URL inside the Android and macOS agents.

## Setup Guides

- Android (Honor Phone & Samsung Tablet): [docs/ANDROID_SETUP.md](docs/ANDROID_SETUP.md)
- macOS (M4 Mac — Phase 2): [docs/MACOS_SETUP.md](docs/MACOS_SETUP.md)
