// swift-tools-version: 6.2
import PackageDescription

// Prototype-only native adapter: a `LiveMedia` over stasel/WebRTC. Not referenced by apps/ios/project.yml, not part of
// the portable LivePeerPrototype package (so `swift test` one level up still builds on any host), and every source
// file is wrapped in `#if canImport(WebRTC)`. The binary is pinned to an exact version and is fetched by SwiftPM at
// resolve time, never vendored. It compiles only for iOS; nothing here has been built or run (see LiveNativeMedia.swift).
let package = Package(
    name: "LivePeerNativeAdapter",
    platforms: [.iOS(.v26)],
    products: [.library(name: "LivePeerNativeAdapter", targets: ["LivePeerNativeAdapter"])],
    dependencies: [
        .package(path: ".."),
        .package(url: "https://github.com/stasel/WebRTC.git", exact: "159.0.0"),
    ],
    targets: [
        .target(
            name: "LivePeerNativeAdapter",
            dependencies: [
                .product(name: "LivePeerPrototype", package: "LivePeer"),
                .product(name: "WebRTC", package: "WebRTC"),
            ],
            // The library's Objective-C headers carry no Sendable annotations.
            swiftSettings: [.swiftLanguageMode(.v5)]),
    ]
)
