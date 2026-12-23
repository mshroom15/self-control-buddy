import AppKit
import Foundation

/// Full-screen, non-dismissable multi-display AppKit lockout overlay.
/// Floats above full-screen Spaces when the partner remotely locks the Mac
/// or a blocked app/website is opened.
@MainActor
final class LockOverlayController {
    private var windows: [NSWindow] = []
    private var isDeviceLock: Bool = false
    var onVerifyReleaseCode: ((String, @escaping (Bool) -> Void) -> Void)?
    var onCheckUnlock: (() -> Void)?

    func show(title: String, message: String, isDeviceLock: Bool) {
        self.isDeviceLock = isDeviceLock
        hide()

        NSApp.activate(ignoringOtherApps: true)
        for screen in NSScreen.screens {
            let window = LockWindow(
                contentRect: screen.frame,
                styleMask: [.borderless],
                backing: .buffered,
                defer: false,
                screen: screen
            )
            window.level = .screenSaver
            window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
            window.isOpaque = true
            window.backgroundColor = NSColor(calibratedWhite: 0.07, alpha: 1.0)
            window.contentView = buildContentView(title: title, message: message, frame: screen.frame, isPrimary: screen == NSScreen.main)
            window.makeKeyAndOrderFront(nil)
            windows.append(window)
        }
    }

    func hide() {
        for win in windows {
            win.orderOut(nil)
            win.close()
        }
        windows.removeAll()
    }

    private func buildContentView(title: String, message: String, frame: NSRect, isPrimary: Bool) -> NSView {
        let root = NSView(frame: NSRect(origin: .zero, size: frame.size))
        root.wantsLayer = true
        root.layer?.backgroundColor = NSColor(calibratedWhite: 0.07, alpha: 1.0).cgColor

        guard isPrimary else { return root }

        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 14
        stack.translatesAutoresizingMaskIntoConstraints = false

        let badge = NSTextField(labelWithString: isDeviceLock ? "DEVICE LOCKED" : "PAUSED")
        badge.font = .systemFont(ofSize: 12, weight: .bold)
        badge.textColor = .white
        badge.wantsLayer = true
        badge.layer?.backgroundColor = NSColor(calibratedRed: 0.71, green: 0.14, blue: 0.09, alpha: 1).cgColor
        badge.layer?.cornerRadius = 6

        let titleLabel = NSTextField(labelWithString: title)
        titleLabel.font = .systemFont(ofSize: 32, weight: .bold)
        titleLabel.textColor = .white

        let msgLabel = NSTextField(wrappingLabelWithString: message)
        msgLabel.font = .systemFont(ofSize: 16, weight: .regular)
        msgLabel.textColor = NSColor(calibratedWhite: 0.82, alpha: 1)
        msgLabel.alignment = .center
        msgLabel.preferredMaxLayoutWidth = 460

        let checkBtn = NSButton(title: "Check unlock status", target: self, action: #selector(handleCheckUnlock))
        checkBtn.bezelStyle = .rounded

        stack.addArrangedSubview(badge)
        stack.addArrangedSubview(titleLabel)
        stack.addArrangedSubview(msgLabel)
        stack.addArrangedSubview(checkBtn)

        if !isDeviceLock {
            let dismissBtn = NSButton(title: "Back to work", target: self, action: #selector(handleDismissBlock))
            dismissBtn.bezelStyle = .rounded
            stack.addArrangedSubview(dismissBtn)
        } else {
            let releaseBtn = NSButton(title: "Enter partner release code…", target: self, action: #selector(handleReleasePrompt))
            releaseBtn.bezelStyle = .inline
            stack.addArrangedSubview(releaseBtn)
        }

        root.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: root.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: root.centerYAnchor)
        ])
        return root
    }

    @objc private func handleCheckUnlock() {
        onCheckUnlock?()
    }

    @objc private func handleDismissBlock() {
        if !isDeviceLock { hide() }
    }

    @objc private func handleReleasePrompt() {
        let alert = NSAlert()
        alert.messageText = "Partner release code"
        alert.informativeText = "Enter the one-time release code generated in your accountability partner's dashboard."
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 220, height: 24))
        input.placeholderString = "e.g. AB12CD-9XY"
        alert.accessoryView = input
        alert.addButton(withTitle: "Unlock")
        alert.addButton(withTitle: "Cancel")

        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let code = input.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !code.isEmpty else { return }
        onVerifyReleaseCode?(code) { [weak self] valid in
            if valid {
                self?.hide()
            } else {
                let fail = NSAlert()
                fail.messageText = "Invalid release code"
                fail.runModal()
            }
        }
    }
}

private final class LockWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
    override func performClose(_ sender: Any?) {}
}
