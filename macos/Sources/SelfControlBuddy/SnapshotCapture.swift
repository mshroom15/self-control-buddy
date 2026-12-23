import Foundation
import CoreGraphics
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

/// Captures a single lightweight JPEG screenshot on demand using macOS 14+ ScreenCaptureKit.
/// Zero idle CPU or battery cost — only runs when the accountability partner clicks Snapshot.
enum SnapshotCapture {
    static func captureJpegBase64(maxWidth: Int = 1280, quality: CGFloat = 0.65) async throws -> String {
        guard PowerInfo.hasScreenRecordingPermission() else {
            throw CaptureError.permissionDenied
        }

        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let display = content.displays.first else {
            throw CaptureError.noDisplay
        }

        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        let scale = display.width > maxWidth ? Double(maxWidth) / Double(display.width) : 1.0
        config.width = max(1, Int(Double(display.width) * scale))
        config.height = max(1, Int(Double(display.height) * scale))
        config.showsCursor = false

        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else {
            throw CaptureError.encodeFailed
        }
        let options: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
        CGImageDestinationAddImage(dest, image, options as CFDictionary)
        guard CGImageDestinationFinalize(dest) else {
            throw CaptureError.encodeFailed
        }
        return (data as Data).base64EncodedString()
    }
}

enum CaptureError: LocalizedError {
    case permissionDenied
    case noDisplay
    case encodeFailed

    var errorDescription: String? {
        switch self {
        case .permissionDenied:
            return "Screen Recording permission is not granted for buddy-agent."
        case .noDisplay:
            return "No active display found."
        case .encodeFailed:
            return "Failed to encode snapshot JPEG."
        }
    }
}
