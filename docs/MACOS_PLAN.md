# Phase 2 Plan: M4 Mac Agent

The backend API and partner web dashboard already support `platform: "macos"` devices and pairing codes, so the M4 Mac agent plugs straight into the same server.

## Planned Architecture

- **Process**: Lightweight Swift or Go background `LaunchDaemon` running under `/Library/LaunchDaemons/com.selfcontrolbuddy.agent.plist`.
- **Anti-bypass**: Create a separate **Admin account** whose password only your friend knows, and use a **Standard account** daily. Because the daemon runs as root in `/Library/LaunchDaemons`, you cannot unload or modify it without your friend's admin password.
- **Usage tracking**: Poll `NSWorkspace.shared.frontmostApplication` (event-driven via `didActivateApplicationNotification`, zero idle CPU) + optional active tab URL inspection for Safari/Chrome/Arc via Automation permissions.
- **App blocking**: Match active bundle ID against synced `appRules` and terminate (`NSRunningApplication.terminate()`) or cover with a full-screen lock window.
- **Website blocking**: Manage a marked section in `/etc/hosts` (pointing blocked domains to `0.0.0.0` + flushing DNS cache) — zero background CPU and zero battery drain! Optional upgrade later: `NEFilterDataProvider` Network Extension.
- **Eco / Active Mode**: Reuses the exact same `POST /api/device/sync` batch endpoint every 30–60 min in Eco Mode, and opens `/ws/device` only when the friend switches the Mac to Active Mode.
- **On-demand snapshots**: Uses macOS `ScreenCaptureKit` (`SCScreenshotManager.captureImage`) on request — needs Screen Recording permission granted once.
- **Remote lockout**: Immediately triggers screen lock via `CGSession -suspend` / `pmset displaysleepnow` and keeps a full-screen overlay active on unlock until the server confirms unlock.
