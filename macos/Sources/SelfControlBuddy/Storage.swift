import Foundation

/// Root-owned configuration and cached policy store.
/// Lives under /Library/Application Support/SelfControlBuddy so a Standard macOS user
/// cannot tamper with rules, pairing credentials, or sync intervals.
final class AgentStorage {
    static let supportDir = URL(fileURLWithPath: "/Library/Application Support/SelfControlBuddy", isDirectory: true)
    static let socketPath = "/var/run/selfcontrolbuddy.sock"
    static let configURL = supportDir.appendingPathComponent("config.json")
    static let policyURL = supportDir.appendingPathComponent("policy.json")
    static let stateURL = supportDir.appendingPathComponent("session_state.json")

    private let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.outputFormatting = [.prettyPrinted, .sortedKeys]
        return e
    }()
    private let decoder = JSONDecoder()

    static func ensureSupportDir() throws {
        try FileManager.default.createDirectory(at: supportDir, withIntermediateDirectories: true)
    }

    func loadConfig() -> AgentConfig? {
        guard let data = try? Data(contentsOf: Self.configURL) else { return nil }
        return try? decoder.decode(AgentConfig.self, from: data)
    }

    func saveConfig(_ config: AgentConfig) throws {
        try Self.ensureSupportDir()
        let data = try encoder.encode(config)
        try data.write(to: Self.configURL, options: .atomic)
        // Lock down device token file so only root can read/write it
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: Self.configURL.path)
    }

    func loadPolicy(deviceId: String) -> DevicePolicy {
        guard let data = try? Data(contentsOf: Self.policyURL),
              let policy = try? decoder.decode(DevicePolicy.self, from: data) else {
            return .empty(deviceId: deviceId)
        }
        return policy
    }

    func savePolicy(_ policy: DevicePolicy) throws {
        try Self.ensureSupportDir()
        let data = try encoder.encode(policy)
        try data.write(to: Self.policyURL, options: .atomic)
        try? FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: Self.policyURL.path)
    }

    func clearAll() {
        try? FileManager.default.removeItem(at: Self.configURL)
        try? FileManager.default.removeItem(at: Self.policyURL)
        try? FileManager.default.removeItem(at: Self.stateURL)
    }
}

/// In-session pending usage/history buffer (capped to keep memory & disk tiny in Eco Mode).
final class SessionBuffer {
    private let lock = NSLock()
    private var events: [HistoryEvent] = []
    private let maxEvents = 400

    func append(_ event: HistoryEvent) {
        lock.lock()
        defer { lock.unlock() }
        events.append(event)
        if events.count > maxEvents {
            events.removeFirst(events.count - maxEvents)
        }
    }

    func drain() -> [HistoryEvent] {
        lock.lock()
        defer { lock.unlock() }
        let out = events
        events.removeAll()
        return out
    }

    func restore(_ batch: [HistoryEvent]) {
        guard !batch.isEmpty else { return }
        lock.lock()
        defer { lock.unlock() }
        events = Array((batch + events).suffix(maxEvents))
    }
}
