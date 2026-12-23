import Foundation

/// Newline-delimited JSON messages exchanged between the root LaunchDaemon
/// and the user's GUI LaunchAgent over /var/run/selfcontrolbuddy.sock.
struct IpcMessage: Codable {
    let type: String
    // Daemon -> Session
    var policy: DevicePolicy? = nil
    var commandId: Int64? = nil
    var lockMessage: String? = nil
    // Session -> Daemon
    var dailyUsage: [DailyUsageItem]? = nil
    var historyEvents: [HistoryEvent]? = nil
    var currentAppPackage: String? = nil
    var currentAppLabel: String? = nil
    var currentUrl: String? = nil
    var screenRecording: Bool? = nil
    var automationOk: Bool? = nil
    var standardAccount: Bool? = nil
    var snapshotBase64: String? = nil
    var snapshotOk: Bool? = nil
    var snapshotError: String? = nil
}

enum IpcCodec {
    private static let encoder = JSONEncoder()
    private static let decoder = JSONDecoder()

    static func encodeLine(_ message: IpcMessage) -> Data? {
        guard var data = try? encoder.encode(message) else { return nil }
        data.append(0x0A) // '\n'
        return data
    }

    static func decodeLine(_ data: Data) -> IpcMessage? {
        guard !data.isEmpty else { return nil }
        return try? decoder.decode(IpcMessage.self, from: data)
    }
}
