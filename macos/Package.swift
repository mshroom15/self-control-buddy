// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "SelfControlBuddyMac",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "buddy-agent", targets: ["SelfControlBuddy"])
    ],
    targets: [
        .executableTarget(
            name: "SelfControlBuddy",
            path: "Sources/SelfControlBuddy",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("IOKit"),
                .linkedFramework("Network"),
                .linkedFramework("CoreGraphics"),
                .linkedFramework("ImageIO"),
                .linkedFramework("UniformTypeIdentifiers")
            ]
        )
    ]
)
