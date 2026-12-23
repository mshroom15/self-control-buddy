import Foundation
import Darwin

/// Root LaunchDaemon runner (`buddy-agent daemon`).
/// Owns /etc/hosts blocking, Eco Mode batch sync, Active Mode WebSocket (with auto-revert),
/// and a local Unix domain socket for exchanging commands/telemetry with the user's GUI session.
final class DaemonRunner {
    private let storage = AgentStorage()
    private let api = ApiClient()
    private var config: AgentConfig?
    private var policy: DevicePolicy = .empty(deviceId: "")

    private var serverFd: Int32 = -1
    private var clientFd: Int32 = -1
    private let clientLock = NSLock()
    private var latestUsage: IpcMessage?
    private let stateLock = NSLock()

    private var ecoTimer: DispatchSourceTimer?
    private var wsTask: URLSessionWebSocketTask?
    private var revertWorkItem: DispatchWorkItem?
    private let ioQueue = DispatchQueue(label: "buddy.daemon.io", qos: .utility)

    func run() {
        config = storage.loadConfig()
        if let cfg = config {
            policy = storage.loadPolicy(deviceId: cfg.deviceId)
            HostsBlocker.apply(blockedDomains: policy.blockedDomains)
        } else {
            fputs("[daemon] Not paired yet. Run `sudo buddy-agent pair --server <url> --code <CODE>`.\n", stderr)
        }

        startIpcServer()
        scheduleEcoTimer()

        if config != nil {
            ioQueue.async { [weak self] in self?.performSync(reason: "eco") }
        }

        dispatchMain()
    }

    // MARK: - Sync & Power Modes

    private func scheduleEcoTimer() {
        ecoTimer?.cancel()
        let intervalSec = max(900, policy.ecoSyncMinutes * 60)
        let timer = DispatchSource.makeTimerSource(queue: ioQueue)
        timer.schedule(deadline: .now() + .seconds(intervalSec), repeating: .seconds(intervalSec))
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            if self.policy.ecoWifiOnly && !PowerInfo.isOnWiFi() {
                return
            }
            self.performSync(reason: self.isActiveModeNow() ? "active" : "eco")
        }
        timer.resume()
        ecoTimer = timer
    }

    private func isActiveModeNow() -> Bool {
        guard policy.powerMode == "active" else { return false }
        guard let until = policy.activeUntil else { return true }
        return until > Int64(Date().timeIntervalSince1970 * 1000)
    }

    private func performSync(reason: String) {
        guard var cfg = config else {
            cfg = storage.loadConfig()
            config = cfg
            if cfg == nil { return }
        }
        guard let activeCfg = config else { return }

        // Ask GUI session for latest usage snapshot if connected
        sendToSession(IpcMessage(type: "flush_usage"))
        Thread.sleep(forTimeInterval: 0.35)

        let usageMsg = stateLock.withLock { () -> IpcMessage? in
            let copy = latestUsage
            latestUsage = nil
            return copy
        }

        let battery = PowerInfo.batteryStatus()
        let permissions: [String: Bool] = [
            "hostsGuard": FileManager.default.isWritableFile(atPath: HostsBlocker.hostsPath),
            "launchDaemon": true,
            "sessionAgent": isSessionConnected(),
            "screenRecording": usageMsg?.screenRecording ?? false,
            "automationOk": usageMsg?.automationOk ?? true,
            "standardAccount": usageMsg?.standardAccount ?? false
        ]

        var alerts: [DeviceAlert] = []
        if usageMsg != nil && usageMsg?.screenRecording == false {
            alerts.append(DeviceAlert(severity: "warning", code: "SCREEN_RECORDING_OFF", message: "Screen Recording permission is disabled on Mac — snapshots unavailable."))
        }
        if usageMsg != nil && usageMsg?.standardAccount == false {
            alerts.append(DeviceAlert(severity: "info", code: "ADMIN_ACCOUNT_ACTIVE", message: "Mac user has Admin privileges — consider switching to a Standard account for stronger accountability."))
        }

        let req = SyncRequest(
            reason: reason,
            batteryLevel: battery.level,
            isCharging: battery.isCharging,
            permissions: permissions,
            dailyUsage: usageMsg?.dailyUsage ?? [],
            historyEvents: usageMsg?.historyEvents ?? [],
            alerts: alerts,
            currentAppPackage: usageMsg?.currentAppPackage,
            currentAppLabel: usageMsg?.currentAppLabel,
            currentUrl: usageMsg?.currentUrl,
            appVersion: "1.0.0"
        )

        do {
            let res = try api.sync(config: activeCfg, payload: req)
            var updatedCfg = activeCfg
            updatedCfg.lastSyncAt = Int64(Date().timeIntervalSince1970 * 1000)
            config = updatedCfg
            try? storage.saveConfig(updatedCfg)

            applyPolicy(res.policy)
            for cmd in res.commands {
                handleCommand(cmd, config: updatedCfg)
            }
        } catch {
            fputs("[daemon] Sync failed: \(error.localizedDescription)\n", stderr)
            // Return unsent history back to GUI session buffer so nothing is lost offline
            if let history = usageMsg?.historyEvents, !history.isEmpty {
                sendToSession(IpcMessage(type: "restore_history", historyEvents: history))
            }
        }
    }

    private func applyPolicy(_ next: DevicePolicy) {
        let oldInterval = policy.ecoSyncMinutes
        policy = next
        try? storage.savePolicy(next)

        // Zero-battery system-wide /etc/hosts update
        HostsBlocker.apply(blockedDomains: next.blockedDomains)

        // Notify GUI session of updated rules & lock state
        sendToSession(IpcMessage(type: "policy_updated", policy: next))

        if next.ecoSyncMinutes != oldInterval {
            scheduleEcoTimer()
        }

        if isActiveModeNow() {
            startActiveWebSocket()
        } else {
            stopActiveWebSocket()
        }
    }

    private func handleCommand(_ cmd: RemoteCommand, config cfg: AgentConfig) {
        switch cmd.type {
        case "LOCK_DEVICE":
            let message = cmd.messagePayload ?? policy.lockMessage
            sendToSession(IpcMessage(type: "show_lock", lockMessage: message))
            HostsBlocker.lockScreenNow()
            api.ackCommand(config: cfg, commandId: cmd.id, status: "completed", message: "Mac screen locked")

        case "UNLOCK_DEVICE":
            sendToSession(IpcMessage(type: "hide_lock"))
            api.ackCommand(config: cfg, commandId: cmd.id, status: "completed", message: "Mac unlocked")

        case "SET_POWER_MODE":
            if cmd.modePayload == "active" {
                startActiveWebSocket(untilMs: cmd.activeUntilPayload)
                api.ackCommand(config: cfg, commandId: cmd.id, status: "completed", message: "Entered Active Mode")
            } else {
                stopActiveWebSocket()
                api.ackCommand(config: cfg, commandId: cmd.id, status: "completed", message: "Entered Eco Mode")
            }

        case "TAKE_SNAPSHOT":
            if !isSessionConnected() {
                api.ackCommand(config: cfg, commandId: cmd.id, status: "failed", message: "No GUI login session connected")
                return
            }
            sendToSession(IpcMessage(type: "take_snapshot", commandId: cmd.id))

        case "SYNC_NOW":
            ioQueue.async { [weak self] in self?.performSync(reason: "active") }
            api.ackCommand(config: cfg, commandId: cmd.id, status: "completed", message: "Immediate sync triggered")

        default:
            api.ackCommand(config: cfg, commandId: cmd.id, status: "completed", message: "Acknowledged")
        }
    }

    // MARK: - Active Mode WebSocket (short-lived, auto-reverts to Eco)

    private func startActiveWebSocket(untilMs: Int64? = nil) {
        guard let cfg = config else { return }
        if wsTask != nil { return }

        let targetUntil = untilMs ?? policy.activeUntil ?? (Int64(Date().timeIntervalSince1970 * 1000) + 15 * 60_000)
        let remainingSec = max(5.0, Double(targetUntil - Int64(Date().timeIntervalSince1970 * 1000)) / 1000.0)

        revertWorkItem?.cancel()
        let revert = DispatchWorkItem { [weak self] in
            self?.stopActiveWebSocket()
        }
        revertWorkItem = revert
        ioQueue.asyncAfter(deadline: .now() + remainingSec, execute: revert)

        guard let task = try? api.makeWebSocketTask(config: cfg) else { return }
        wsTask = task
        task.resume()
        receiveNextWsMessage(task)
    }

    private func stopActiveWebSocket() {
        revertWorkItem?.cancel()
        revertWorkItem = nil
        wsTask?.cancel(with: .normalClosure, reason: "eco_mode".data(using: .utf8))
        wsTask = nil
    }

    private func receiveNextWsMessage(_ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            guard let self else { return }
            switch result {
            case .success(let msg):
                if case .string(let text) = msg, let data = text.data(using: .utf8), let cfg = self.config {
                    self.handleWsJson(data, config: cfg)
                }
                if self.wsTask === task {
                    self.receiveNextWsMessage(task)
                }
            case .failure:
                if self.wsTask === task {
                    self.stopActiveWebSocket()
                }
            }
        }
    }

    private func handleWsJson(_ data: Data, config cfg: AgentConfig) {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["type"] as? String else { return }

        switch type {
        case "command":
            if let cmdObj = obj["command"],
               let cmdData = try? JSONSerialization.data(withJSONObject: cmdObj),
               let cmd = try? JSONDecoder().decode(RemoteCommand.self, from: cmdData) {
                handleCommand(cmd, config: cfg)
            }
        case "policy_updated":
            if let polObj = obj["policy"],
               let polData = try? JSONSerialization.data(withJSONObject: polObj),
               let pol = try? JSONDecoder().decode(DevicePolicy.self, from: polData) {
                applyPolicy(pol)
            }
        case "enter_eco":
            stopActiveWebSocket()
        default:
            break
        }
    }

    private func sendLiveStateToWs(appPackage: String?, appLabel: String?, url: String?) {
        guard let task = wsTask else { return }
        let battery = PowerInfo.batteryStatus()
        var obj: [String: Any] = ["type": "live_state", "isCharging": battery.isCharging]
        if let lvl = battery.level { obj["batteryLevel"] = lvl }
        if let appPackage { obj["currentAppPackage"] = appPackage }
        if let appLabel { obj["currentAppLabel"] = appLabel }
        if let url { obj["currentUrl"] = url }
        guard let data = try? JSONSerialization.data(withJSONObject: obj),
              let text = String(data: data, encoding: .utf8) else { return }
        task.send(.string(text)) { _ in }
    }

    // MARK: - Local Unix Domain Socket IPC

    private func startIpcServer() {
        unlink(AgentStorage.socketPath)
        serverFd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard serverFd >= 0 else { return }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        _ = AgentStorage.socketPath.withCString { cstr in
            withUnsafeMutableBytes(of: &addr.sun_path) { buf in
                let count = min(strlen(cstr) + 1, buf.count)
                buf.copyMemory(from: UnsafeRawBufferPointer(start: cstr, count: count))
            }
        }

        let len = socklen_t(MemoryLayout<sockaddr_un>.size)
        let bindOk = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(serverFd, $0, len)
            }
        }
        guard bindOk == 0 else { return }
        // Allow user GUI LaunchAgent to connect while config/token remain root-only
        chmod(AgentStorage.socketPath, 0o666)
        listen(serverFd, 4)

        DispatchQueue.global(qos: .utility).async { [weak self] in
            self?.acceptLoop()
        }
    }

    private func acceptLoop() {
        while serverFd >= 0 {
            let fd = accept(serverFd, nil, nil)
            if fd < 0 { continue }
            clientLock.withLock {
                if clientFd >= 0 { close(clientFd) }
                clientFd = fd
            }
            sendToSession(IpcMessage(type: "policy_updated", policy: policy))
            readSessionLoop(fd: fd)
        }
    }

    private func readSessionLoop(fd: Int32) {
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
                    handleSessionMessage(msg)
                }
            }
        }
        clientLock.withLock {
            if clientFd == fd {
                close(fd)
                clientFd = -1
            }
        }
    }

    private func handleSessionMessage(_ msg: IpcMessage) {
        switch msg.type {
        case "usage_report":
            stateLock.withLock { latestUsage = msg }
        case "live_state":
            sendLiveStateToWs(appPackage: msg.currentAppPackage, appLabel: msg.currentAppLabel, url: msg.currentUrl)
        case "snapshot_result":
            guard let cfg = config else { return }
            if msg.snapshotOk == true, let b64 = msg.snapshotBase64 {
                ioQueue.async { [weak self] in
                    guard let self else { return }
                    do {
                        try self.api.uploadSnapshot(config: cfg, imageBase64: b64, activeApp: msg.currentAppLabel, commandId: msg.commandId)
                    } catch {
                        if let cmdId = msg.commandId {
                            self.api.ackCommand(config: cfg, commandId: cmdId, status: "failed", message: error.localizedDescription)
                        }
                    }
                }
            } else if let cmdId = msg.commandId {
                api.ackCommand(config: cfg, commandId: cmdId, status: "failed", message: msg.snapshotError ?? "Snapshot failed")
            }
        case "sync_request":
            ioQueue.async { [weak self] in self?.performSync(reason: "active") }
        case "verify_release":
            guard let cfg = config, let code = msg.lockMessage else { return }
            ioQueue.async { [weak self] in
                guard let self else { return }
                let valid = self.api.verifyReleaseCode(config: cfg, code: code)
                if valid {
                    self.sendToSession(IpcMessage(type: "release_result", snapshotOk: true))
                    self.sendToSession(IpcMessage(type: "hide_lock"))
                } else {
                    self.sendToSession(IpcMessage(type: "release_result", snapshotOk: false))
                }
            }
        default:
            break
        }
    }

    private func isSessionConnected() -> Bool {
        clientLock.withLock { clientFd >= 0 }
    }

    private func sendToSession(_ msg: IpcMessage) {
        guard let data = IpcCodec.encodeLine(msg) else { return }
        clientLock.withLock {
            guard clientFd >= 0 else { return }
            data.withUnsafeBytes { raw in
                guard let base = raw.baseAddress else { return }
                _ = write(clientFd, base, raw.count)
            }
        }
    }
}
