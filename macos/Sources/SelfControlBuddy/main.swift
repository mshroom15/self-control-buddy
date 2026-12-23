import Foundation

let args = Array(CommandLine.arguments.dropFirst())
let command = args.first ?? "help"

func flagValue(_ name: String) -> String? {
    guard let idx = args.firstIndex(of: name), idx + 1 < args.count else { return nil }
    return args[idx + 1]
}

let storage = AgentStorage()
let api = ApiClient()

switch command {
case "daemon":
    DaemonRunner().run()

case "session":
    SessionRunner().run()

case "pair":
    guard let server = flagValue("--server"), let code = flagValue("--code") else {
        fputs("Usage: sudo buddy-agent pair --server <https://your-server> --code <6-CHAR-CODE> [--name \"M4 Mac\"]\n", stderr)
        exit(1)
    }
    let name = flagValue("--name") ?? Host.current().localizedName ?? "M4 Mac"
    do {
        let res = try api.pair(serverUrl: server, code: code, deviceName: name)
        let cfg = AgentConfig(
            serverUrl: server.trimmingCharacters(in: CharacterSet(charactersIn: "/")),
            deviceId: res.deviceId,
            deviceToken: res.deviceToken,
            deviceName: res.deviceName,
            lastSyncAt: Int64(Date().timeIntervalSince1970 * 1000)
        )
        try storage.saveConfig(cfg)
        try storage.savePolicy(res.policy)
        HostsBlocker.apply(blockedDomains: res.policy.blockedDomains)
        print("Paired successfully as \"\(res.deviceName)\" (id: \(res.deviceId))")
    } catch {
        fputs("Pairing failed: \(error.localizedDescription)\n", stderr)
        exit(1)
    }

case "status":
    guard let cfg = storage.loadConfig() else {
        print("Status: Not paired")
        exit(0)
    }
    let policy = storage.loadPolicy(deviceId: cfg.deviceId)
    print("Device: \(cfg.deviceName) (\(cfg.deviceId))")
    print("Server: \(cfg.serverUrl)")
    print("Power Mode: \(policy.powerMode) (Eco sync every \(policy.ecoSyncMinutes)m)")
    print("Locked: \(policy.isLocked)")
    print("Blocked apps: \(policy.blockedBundleIds.count), Blocked domains: \(policy.blockedDomains.count)")
    print("Screen Recording permission: \(PowerInfo.hasScreenRecordingPermission() ? "granted" : "missing")")
    print("Standard (non-admin) account: \(PowerInfo.isStandardAccount() ? "yes" : "no")")

case "verify-release":
    guard let code = flagValue("--release-code") else {
        fputs("Usage: sudo buddy-agent verify-release --release-code <CODE>\n", stderr)
        exit(1)
    }
    guard let cfg = storage.loadConfig() else {
        print("No paired config found; allowing cleanup.")
        exit(0)
    }
    let valid = api.verifyReleaseCode(config: cfg, code: code)
    if valid {
        HostsBlocker.clear()
        storage.clearAll()
        print("Release code verified. /etc/hosts cleared.")
        exit(0)
    } else {
        fputs("Invalid or expired release code. Uninstall blocked.\n", stderr)
        exit(2)
    }

default:
    print("""
    Self-Control Buddy macOS Agent (Phase 2)

    Commands:
      daemon                                      Run root LaunchDaemon (eco sync, active WS, /etc/hosts)
      session                                     Run GUI LaunchAgent (usage tracking, snapshots, lock overlay)
      pair --server <url> --code <code> [--name]  Pair this Mac using a partner dashboard code
      status                                      Show local pairing, policy, and permission status
      verify-release --release-code <code>        Verify partner release code and clear /etc/hosts
    """)
}
