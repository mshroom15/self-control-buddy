import Foundation

struct AppRule: Codable, Equatable {
    let packageName: String
    let appLabel: String
    let blocked: Bool
    let dailyLimitMinutes: Int?
}

struct DomainRule: Codable, Equatable {
    let domain: String
    let blocked: Bool
}

struct DevicePolicy: Codable, Equatable {
    let deviceId: String
    let rulesVersion: Int
    let powerMode: String // "eco" or "active"
    let activeUntil: Int64?
    let ecoSyncMinutes: Int
    let ecoWifiOnly: Bool
    let isLocked: Bool
    let lockMessage: String
    let appRules: [AppRule]
    let domainRules: [DomainRule]
    let serverTime: Int64?

    static func empty(deviceId: String) -> DevicePolicy {
        DevicePolicy(
            deviceId: deviceId,
            rulesVersion: 0,
            powerMode: "eco",
            activeUntil: nil,
            ecoSyncMinutes: 45,
            ecoWifiOnly: false,
            isLocked: false,
            lockMessage: "Device locked by your accountability partner.",
            appRules: [],
            domainRules: [],
            serverTime: nil
        )
    }

    var blockedBundleIds: Set<String> {
        Set(appRules.filter { $0.blocked }.map { $0.packageName.lowercased() })
    }

    var dailyLimitsMinutes: [String: Int] {
        var map: [String: Int] = [:]
        for rule in appRules {
            if let limit = rule.dailyLimitMinutes, limit >= 0 {
                map[rule.packageName.lowercased()] = limit
            }
        }
        return map
    }

    var blockedDomains: [String] {
        domainRules.filter { $0.blocked }.map { $0.domain.lowercased() }
    }

    func isDomainBlocked(_ rawHostOrUrl: String) -> Bool {
        let host = DomainNormalizer.extractHost(rawHostOrUrl)
        guard !host.isEmpty else { return false }
        return blockedDomains.contains { blocked in
            host == blocked || host.hasSuffix(".\(blocked)")
        }
    }
}

enum DomainNormalizer {
    static func extractHost(_ raw: String) -> String {
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if value.hasPrefix("https://") { value.removeFirst(8) }
        if value.hasPrefix("http://") { value.removeFirst(7) }
        if let slash = value.firstIndex(of: "/") { value = String(value[..<slash]) }
        if let q = value.firstIndex(of: "?") { value = String(value[..<q]) }
        if let hash = value.firstIndex(of: "#") { value = String(value[..<hash]) }
        if let colon = value.firstIndex(of: ":") { value = String(value[..<colon]) }
        if value.hasPrefix("www.") { value.removeFirst(4) }
        return value.trimmingCharacters(in: CharacterSet(charactersIn: "."))
    }
}

struct JSONValue: Codable {
    let stringValue: String?
    let intValue: Int64?
    let boolValue: Bool?

    init(_ value: String) {
        self.stringValue = value
        self.intValue = nil
        self.boolValue = nil
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let b = try? container.decode(Bool.self) {
            boolValue = b; stringValue = nil; intValue = nil
        } else if let i = try? container.decode(Int64.self) {
            intValue = i; stringValue = nil; boolValue = nil
        } else if let d = try? container.decode(Double.self) {
            intValue = Int64(d); stringValue = nil; boolValue = nil
        } else if let s = try? container.decode(String.self) {
            stringValue = s; intValue = nil; boolValue = nil
        } else {
            stringValue = nil; intValue = nil; boolValue = nil
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        if let s = stringValue { try container.encode(s) }
        else if let i = intValue { try container.encode(i) }
        else if let b = boolValue { try container.encode(b) }
        else { try container.encodeNil() }
    }
}

struct RemoteCommand: Codable {
    let id: Int64
    let type: String
    let payload: [String: JSONValue]
    let createdAt: Int64?

    var messagePayload: String? { payload["message"]?.stringValue }
    var modePayload: String? { payload["mode"]?.stringValue }
    var activeUntilPayload: Int64? { payload["activeUntil"]?.intValue }
}

struct PairResponse: Codable {
    let deviceId: String
    let deviceToken: String
    let deviceName: String
    let policy: DevicePolicy
}

struct DailyUsageItem: Codable {
    let date: String
    let packageName: String
    let appLabel: String
    let foregroundMs: Int64
    let launchCount: Int
}

struct HistoryEvent: Codable {
    let eventType: String // "app", "web", "block", "system"
    let target: String
    let label: String
    let durationMs: Int64?
    let blocked: Bool
    let occurredAt: Int64

    init(
        eventType: String,
        target: String,
        label: String,
        durationMs: Int64? = nil,
        blocked: Bool = false,
        occurredAt: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        self.eventType = eventType
        self.target = target
        self.label = label
        self.durationMs = durationMs
        self.blocked = blocked
        self.occurredAt = occurredAt
    }
}

struct DeviceAlert: Codable {
    let severity: String // "info", "warning", "critical"
    let code: String
    let message: String
}

struct SyncRequest: Codable {
    let reason: String
    let batteryLevel: Int?
    let isCharging: Bool
    let permissions: [String: Bool]
    let dailyUsage: [DailyUsageItem]
    let historyEvents: [HistoryEvent]
    let alerts: [DeviceAlert]
    let currentAppPackage: String?
    let currentAppLabel: String?
    let currentUrl: String?
    let appVersion: String
}

struct SyncResponse: Codable {
    let policy: DevicePolicy
    let commands: [RemoteCommand]
    let serverTime: Int64
}

struct AgentConfig: Codable {
    var serverUrl: String
    var deviceId: String
    var deviceToken: String
    var deviceName: String
    var lastSyncAt: Int64
}

struct ReleaseVerifyResponse: Codable {
    let valid: Bool
}
