import AppKit
import Foundation

/// Event-driven app & browser usage tracker using NSWorkspace notifications.
/// Keeps idle CPU and battery usage near zero on Apple Silicon (M4) Macs.
final class UsageTracker {
    private let lock = NSLock()
    private var currentDateKey: String = Self.todayKey()
    private var activeBundleId: String?
    private var activeAppLabel: String?
    private var activeStartedAt: Date?
    private var activeUrl: String?
    private var durationsMs: [String: Int64] = [:]
    private var launches: [String: Int] = [:]
    private var labels: [String: String] = [:]
    private var lastUrlCheck: Date = .distantPast
    private var lastReportedUrl: String = ""
    private var automationHealthy: Bool = true

    private let buffer = SessionBuffer()
    private var workspaceObserver: NSObjectProtocol?

    private let protectedBundles: Set<String> = [
        "com.apple.finder",
        "com.apple.systempreferences",
        "com.apple.loginwindow",
        "com.apple.securityagent",
        "com.selfcontrolbuddy.agent"
    ]

    private let browserScripts: [String: String] = [
        "com.apple.safari": "tell application \"Safari\" to if (count of windows) > 0 then return URL of current tab of front window",
        "com.google.chrome": "tell application \"Google Chrome\" to if (count of windows) > 0 then return URL of active tab of front window",
        "company.thebrowser.browser": "tell application \"Arc\" to if (count of windows) > 0 then return URL of active tab of front window",
        "com.brave.browser": "tell application \"Brave Browser\" to if (count of windows) > 0 then return URL of active tab of front window",
        "com.microsoft.edgemac": "tell application \"Microsoft Edge\" to if (count of windows) > 0 then return URL of active tab of front window"
    ]

    var onPolicyViolation: ((String, String) -> Void)?
    var onLiveAppChange: ((String, String, String?) -> Void)?

    private var currentPolicy: () -> DevicePolicy

    init(policyProvider: @escaping () -> DevicePolicy) {
        self.currentPolicy = policyProvider
    }

    func start() {
        workspaceObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            self?.handleActivated(app)
        }

        if let front = NSWorkspace.shared.frontmostApplication {
            handleActivated(front)
        }
    }

    func stop() {
        if let obs = workspaceObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(obs)
            workspaceObserver = nil
        }
    }

    func enforceCurrentAppIfNeeded() {
        guard let front = NSWorkspace.shared.frontmostApplication else { return }
        handleActivated(front, countLaunch: false)
    }

    func pollBrowserIfFrontmost() {
        let bundle = lock.withLock { activeBundleId ?? "" }
        guard let scriptSource = browserScripts[bundle] else { return }
        guard Date().timeIntervalSince(lastUrlCheck) >= 3.0 else { return }
        lastUrlCheck = Date()

        guard let urlText = runAppleScript(scriptSource), !urlText.isEmpty else { return }
        let host = DomainNormalizer.extractHost(urlText)
        guard !host.isEmpty else { return }

        let policy = currentPolicy()
        if policy.isDomainBlocked(host) {
            buffer.append(HistoryEvent(eventType: "block", target: host, label: "Blocked website", blocked: true))
            onPolicyViolation?("Website blocked", "Access to \(host) is paused by your accountability partner.")
            return
        }

        if host != lastReportedUrl {
            lastReportedUrl = host
            lock.withLock { activeUrl = host }
            buffer.append(HistoryEvent(eventType: "web", target: host, label: host))
            let appLabel = lock.withLock { activeAppLabel ?? bundle }
            onLiveAppChange?(bundle, appLabel, host)
        }
    }

    func snapshotUsagePayload() -> (
        daily: [DailyUsageItem],
        history: [HistoryEvent],
        currentAppPackage: String?,
        currentAppLabel: String?,
        currentUrl: String?,
        automationOk: Bool
    ) {
        lock.withLock {
            rolloverIfNewDayLocked()
            // Flush active elapsed duration without resetting session tracking
            let now = Date()
            if let bid = activeBundleId, let started = activeStartedAt {
                let delta = Int64(max(0, now.timeIntervalSince(started) * 1000))
                durationsMs[bid, default: 0] += delta
                activeStartedAt = now
            }

            let items = durationsMs.compactMap { (pkg, ms) -> DailyUsageItem? in
                guard ms >= 5_000 else { return nil }
                return DailyUsageItem(
                    date: currentDateKey,
                    packageName: pkg,
                    appLabel: labels[pkg] ?? pkg,
                    foregroundMs: ms,
                    launchCount: launches[pkg] ?? 0
                )
            }.sorted { $0.foregroundMs > $1.foregroundMs }

            return (
                daily: items,
                history: buffer.drain(),
                currentAppPackage: activeBundleId,
                currentAppLabel: activeAppLabel,
                currentUrl: activeUrl,
                automationOk: automationHealthy
            )
        }
    }

    func restoreHistory(_ events: [HistoryEvent]) {
        buffer.restore(events)
    }

    private func handleActivated(_ app: NSRunningApplication, countLaunch: Bool = true) {
        guard let rawBundle = app.bundleIdentifier?.lowercased() else { return }
        let appName = app.localizedName ?? rawBundle
        let policy = currentPolicy()

        if !protectedBundles.contains(rawBundle) {
            if policy.blockedBundleIds.contains(rawBundle) {
                buffer.append(HistoryEvent(eventType: "block", target: rawBundle, label: "\(appName) (blocked)", blocked: true))
                app.terminate()
                onPolicyViolation?("\(appName) is blocked", "Your accountability partner paused access to \(appName).")
                return
            }

            if let limitMin = policy.dailyLimitsMinutes[rawBundle] {
                let usedMs = currentDurationMs(for: rawBundle)
                if Int(usedMs / 60_000) >= limitMin {
                    buffer.append(HistoryEvent(eventType: "block", target: rawBundle, label: "\(appName) (daily limit reached)", blocked: true))
                    app.terminate()
                    onPolicyViolation?("Daily limit reached", "You reached your \(limitMin)-minute daily limit for \(appName).")
                    return
                }
            }
        }

        let changed: Bool = lock.withLock {
            rolloverIfNewDayLocked()
            let now = Date()
            if let prev = activeBundleId, let started = activeStartedAt {
                durationsMs[prev, default: 0] += Int64(max(0, now.timeIntervalSince(started) * 1000))
            }
            let isChange = activeBundleId != rawBundle
            activeBundleId = rawBundle
            activeAppLabel = appName
            activeStartedAt = now
            labels[rawBundle] = appName
            if countLaunch && isChange {
                launches[rawBundle, default: 0] += 1
                activeUrl = nil
            }
            return isChange
        }

        if changed && !protectedBundles.contains(rawBundle) {
            buffer.append(HistoryEvent(eventType: "app", target: rawBundle, label: appName))
            onLiveAppChange?(rawBundle, appName, nil)
        }
    }

    private func currentDurationMs(for bundleId: String) -> Int64 {
        lock.withLock {
            var total = durationsMs[bundleId] ?? 0
            if activeBundleId == bundleId, let started = activeStartedAt {
                total += Int64(max(0, Date().timeIntervalSince(started) * 1000))
            }
            return total
        }
    }

    private func rolloverIfNewDayLocked() {
        let today = Self.todayKey()
        if today != currentDateKey {
            currentDateKey = today
            durationsMs.removeAll()
            launches.removeAll()
        }
    }

    private func runAppleScript(_ source: String) -> String? {
        var errorDict: NSDictionary?
        guard let script = NSAppleScript(source: source) else { return nil }
        let output = script.executeAndReturnError(&errorDict)
        if let err = errorDict {
            // Error -1743 indicates macOS Automation permission not granted
            if (err[NSAppleScript.errorNumber] as? Int) == -1743 {
                automationHealthy = false
            }
            return nil
        }
        automationHealthy = true
        return output.stringValue
    }

    static func todayKey() -> String {
        let fmt = DateFormatter()
        fmt.dateFormat = "yyyy-MM-dd"
        fmt.locale = Locale(identifier: "en_US_POSIX")
        return fmt.string(from: Date())
    }
}
