import Foundation
import IOKit.ps
import CoreGraphics
import Network

enum PowerInfo {
    /// Reads battery percentage and charging status from IOKit (works on M4 MacBooks; returns nil/false on desktops).
    static func batteryStatus() -> (level: Int?, isCharging: Bool) {
        guard let snapshot = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
              let sources = IOPSCopyPowerSourcesList(snapshot)?.takeRetainedValue() as? [CFTypeRef] else {
            return (nil, false)
        }

        for source in sources {
            guard let desc = IOPSGetPowerSourceDescription(snapshot, source)?.takeUnretainedValue() as? [String: Any] else {
                continue
            }
            let current = desc[kIOPSCurrentCapacityKey as String] as? Int
            let maxCap = desc[kIOPSMaxCapacityKey as String] as? Int
            let charging = (desc[kIOPSIsChargingKey as String] as? Bool) ?? false
            let powerSource = desc[kIOPSPowerSourceStateKey as String] as? String
            let onAC = powerSource == (kIOPSACPowerValue as String)

            if let current, let maxCap, maxCap > 0 {
                let pct = min(100, max(0, (current * 100) / maxCap))
                return (pct, charging || onAC)
            }
        }
        return (nil, false)
    }

    static func isOnWiFi() -> Bool {
        let monitor = NWPathMonitor()
        let sema = DispatchSemaphore(value: 0)
        var onWifi = true
        monitor.pathUpdateHandler = { path in
            onWifi = path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet)
            sema.signal()
        }
        let queue = DispatchQueue(label: "buddy.wifi.check")
        monitor.start(queue: queue)
        _ = sema.wait(timeout: .now() + 1.0)
        monitor.cancel()
        return onWifi
    }

    static func hasScreenRecordingPermission() -> Bool {
        CGPreflightScreenCaptureAccess()
    }

    static func isStandardAccount() -> Bool {
        // Checks whether current login user is NOT in the admin group (best anti-tamper on macOS)
        let proc = Process()
        let pipe = Pipe()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/id")
        proc.arguments = ["-Gn"]
        proc.standardOutput = pipe
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            proc.waitUntilExit()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            let groups = String(data: data, encoding: .utf8) ?? ""
            return !groups.split(whereSeparator: { $0.isWhitespace }).contains("admin")
        } catch {
            return false
        }
    }

    static func osVersionString() -> String {
        let v = ProcessInfo.processInfo.operatingSystemVersion
        return "macOS \(v.majorVersion).\(v.minorVersion).\(v.patchVersion)"
    }

    static func hardwareModel() -> String {
        var size = 0
        sysctlbyname("hw.model", nil, &size, nil, 0)
        guard size > 0 else { return "Mac" }
        var buf = [CChar](repeating: 0, count: size)
        sysctlbyname("hw.model", &buf, &size, nil, 0)
        return String(cString: buf)
    }
}
