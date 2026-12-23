import Foundation

/// Zero-battery, system-wide website blocking via a managed block in /etc/hosts.
/// Only writes and flushes DNS cache when the blocked domain set actually changes.
enum HostsBlocker {
    static let hostsPath = "/etc/hosts"
    static let beginMarker = "# BEGIN SELF-CONTROL-BUDDY"
    static let endMarker = "# END SELF-CONTROL-BUDDY"

    private static var lastAppliedSignature: String = ""

    @discardableResult
    static func apply(blockedDomains: [String]) -> Bool {
        let normalized = Array(
            Set(
                blockedDomains
                    .map { DomainNormalizer.extractHost($0) }
                    .filter { !$0.isEmpty }
            )
        ).sorted()

        let signature = normalized.joined(separator: ",")
        if signature == lastAppliedSignature && hasValidMarkerState(expectBlock: !normalized.isEmpty) {
            return true
        }

        guard let existing = try? String(contentsOfFile: hostsPath, encoding: .utf8) else {
            return false
        }

        let stripped = stripManagedBlock(from: existing)
        let nextContent: String
        if normalized.isEmpty {
            nextContent = stripped
        } else {
            var lines: [String] = [beginMarker]
            for domain in normalized {
                lines.append("0.0.0.0 \(domain)")
                lines.append(":: \(domain)")
                lines.append("0.0.0.0 www.\(domain)")
                lines.append(":: www.\(domain)")
            }
            lines.append(endMarker)
            let sep = stripped.hasSuffix("\n") ? "\n" : "\n\n"
            nextContent = stripped + sep + lines.joined(separator: "\n") + "\n"
        }

        do {
            try nextContent.write(toFile: hostsPath, atomically: true, encoding: .utf8)
            lastAppliedSignature = signature
            flushDnsCache()
            return true
        } catch {
            FileHandle.standardError.write(Data("[hosts] Failed to update /etc/hosts: \(error)\n".utf8))
            return false
        }
    }

    static func clear() {
        apply(blockedDomains: [])
    }

    static func stripManagedBlock(from content: String) -> String {
        var result: [String] = []
        var skipping = false
        for line in content.components(separatedBy: .newlines) {
            if line.trimmingCharacters(in: .whitespaces) == beginMarker {
                skipping = true
                continue
            }
            if line.trimmingCharacters(in: .whitespaces) == endMarker {
                skipping = false
                continue
            }
            if !skipping {
                result.append(line)
            }
        }
        // Trim extra trailing blank lines while keeping a single trailing newline
        while let last = result.last, last.trimmingCharacters(in: .whitespaces).isEmpty {
            result.removeLast()
        }
        return result.joined(separator: "\n") + "\n"
    }

    private static func hasValidMarkerState(expectBlock: Bool) -> Bool {
        guard let content = try? String(contentsOfFile: hostsPath, encoding: .utf8) else { return false }
        let contains = content.contains(beginMarker) && content.contains(endMarker)
        return expectBlock == contains
    }

    private static func flushDnsCache() {
        runShell("/usr/bin/dscacheutil", ["-flushcache"])
        runShell("/usr/bin/killall", ["-HUP", "mDNSResponder"])
    }

    static func lockScreenNow() {
        runShell("/usr/bin/pmset", ["displaysleepnow"])
    }

    @discardableResult
    static func runShell(_ launchPath: String, _ args: [String]) -> Int32 {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: launchPath)
        task.arguments = args
        task.standardOutput = FileHandle.nullDevice
        task.standardError = FileHandle.nullDevice
        do {
            try task.run()
            task.waitUntilExit()
            return task.terminationStatus
        } catch {
            return -1
        }
    }
}
