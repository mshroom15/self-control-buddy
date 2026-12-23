import AppKit
import Foundation
import Darwin

/// Login-session GUI helper (`buddy-agent session`).
/// Connects to the root LaunchDaemon over /var/run/selfcontrolbuddy.sock to run
/// NSWorkspace tracking, browser URL checks, multi-display lock overlays, and
/// on-demand ScreenCaptureKit snapshots.
final class SessionRunner: NSObject, NSApplicationDelegate {
    private var policy: DevicePolicy = .empty(deviceId: "")
    private var sockFd: Int32 = -1
    private let sockLock = NSLock()
    private var browserTimer: Timer?
    private var releaseCallback: ((Bool) -> Void)?

    private lazy var tracker = UsageTracker { [weak self] in
        self?.policy ?? .empty(deviceId: "")
    }
    private var overlay: LockOverlayController?

    func run() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory) // Invisible background helper (no Dock icon)
        app.delegate = self
        app.run()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        Task { @MainActor in
            let ctrl = LockOverlayController()
            ctrl.onCheckUnlock = { [weak self] in
                self?.sendToDaemon(IpcMessage(type: "sync_request"))
            }
            ctrl.onVerifyReleaseCode = { [weak self] code, completion in
                self?.releaseCallback = completion
                self?.sendToDaemon(IpcMessage(type: "verify_release", lockMessage: code))
            }
            self.overlay = ctrl
        }

        tracker.onPolicyViolation = { [weak self] title, message in
            Task { @MainActor in
                self?.overlay?.show(title: title, message: message, isDeviceLock: false)
            }
        }
        tracker.onLiveAppChange = { [weak self] bundle, label, url in
            self?.sendToDaemon(IpcMessage(type: "live_state", currentAppPackage: bundle, currentAppLabel: label, currentUrl: url))
        }
        tracker.start()

        // Only checks browser URL when a known browser is frontmost (minimal battery cost)
        browserTimer = Timer.scheduledTimer(withTimeInterval: 3.0, repeats: true) { [weak self] _ in
            self?.tracker.pollBrowserIfFrontmost()
        }

        DispatchQueue.global(qos: .utility).async { [weak self] in
            self?.connectLoop()
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        browserTimer?.invalidate()
        tracker.stop()
    }

    private func connectLoop() {
        while true {
            let fd = socket(AF_UNIX, SOCK_STREAM, 0)
            if fd >= 0 {
                var addr = sockaddr_un()
                addr.sun_family = sa_family_t(AF_UNIX)
                _ = AgentStorage.socketPath.withCString { cstr in
                    withUnsafeMutableBytes(of: &addr.sun_path) { buf in
                        let count = min(strlen(cstr) + 1, buf.count)
                        buf.copyMemory(from: UnsafeRawBufferPointer(start: cstr, count: count))
                    }
                }
                let ok = withUnsafePointer(to: &addr) { ptr in
                    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                        connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
                    }
                }
                if ok == 0 {
                    sockLock.lock()
                    sockFd = fd
                    sockLock.unlock()
                    readLoop(fd: fd)
                } else {
                    close(fd)
                }
            }
            Thread.sleep(forTimeInterval: 5.0)
        }
    }

    private func readLoop(fd: Int32) {
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        while true {
            let n = read(fd, &chunk, chunk.count)
            if n <= 0 { break }
            buffer.append(contentsOf: chunk[0..<n])
            while let nl = buffer.firstIndex(of: 0x0A) {
                let line = buffer[..<nl]
                buffer.removeSubrange(...nl)
                if let msg = IpcCodec.decodeLine(Data(line)) {
                    handleDaemonMessage(msg)
                }
            }
        }
        sockLock.lock()
        if sockFd == fd {
            close(fd)
            sockFd = -1
        }
        sockLock.unlock()
    }

    private func handleDaemonMessage(_ msg: IpcMessage) {
        switch msg.type {
        case "policy_updated":
            guard let next = msg.policy else { return }
            self.policy = next
            DispatchQueue.main.async { [weak self] in
                self?.tracker.enforceCurrentAppIfNeeded()
                Task { @MainActor in
                    if next.isLocked {
                        self?.overlay?.show(title: "Device locked", message: next.lockMessage, isDeviceLock: true)
                    } else {
                        self?.overlay?.hide()
                    }
                }
            }

        case "flush_usage":
            let snap = tracker.snapshotUsagePayload()
            sendToDaemon(
                IpcMessage(
                    type: "usage_report",
                    dailyUsage: snap.daily,
                    historyEvents: snap.history,
                    currentAppPackage: snap.currentAppPackage,
                    currentAppLabel: snap.currentAppLabel,
                    currentUrl: snap.currentUrl,
                    screenRecording: PowerInfo.hasScreenRecordingPermission(),
                    automationOk: snap.automationOk,
                    standardAccount: PowerInfo.isStandardAccount()
                )
            )

        case "restore_history":
            if let events = msg.historyEvents {
                tracker.restoreHistory(events)
            }

        case "show_lock":
            let text = msg.lockMessage ?? policy.lockMessage
            Task { @MainActor in
                self.overlay?.show(title: "Device locked", message: text, isDeviceLock: true)
            }

        case "hide_lock":
            Task { @MainActor in
                self.overlay?.hide()
            }

        case "take_snapshot":
            let cmdId = msg.commandId
            Task {
                let activeLabel = await MainActor.run {
                    NSWorkspace.shared.frontmostApplication?.localizedName
                }
                do {
                    let b64 = try await SnapshotCapture.captureJpegBase64()
                    self.sendToDaemon(
                        IpcMessage(
                            type: "snapshot_result",
                            commandId: cmdId,
                            currentAppLabel: activeLabel,
                            snapshotBase64: b64,
                            snapshotOk: true
                        )
                    )
                } catch {
                    self.sendToDaemon(
                        IpcMessage(
                            type: "snapshot_result",
                            commandId: cmdId,
                            snapshotOk: false,
                            snapshotError: error.localizedDescription
                        )
                    )
                }
            }

        case "release_result":
            let valid = msg.snapshotOk ?? false
            DispatchQueue.main.async { [weak self] in
                self?.releaseCallback?(valid)
                self?.releaseCallback = nil
            }

        default:
            break
        }
    }

    private func sendToDaemon(_ msg: IpcMessage) {
        guard let data = IpcCodec.encodeLine(msg) else { return }
        sockLock.lock()
        defer { sockLock.unlock() }
        guard sockFd >= 0 else { return }
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            _ = write(sockFd, base, raw.count)
        }
    }
}
