// swift-tools-version: 6.2
import Foundation
import PackageDescription

// Offline prototype of the iPhone side of the experimental Live (WebRTC) broker contract.
// Depends on the in-repo JarvisCore by path, only to reuse its Voice typed-input types (VoiceTypedInput,
// VoiceTypedHandoff, VoiceServerMessage, VoiceClientMessage). No third-party package, no native WebRTC library, and
// not referenced by apps/ios/project.yml; JarvisCore itself is not changed.
// Run with `swift test` from this directory.
//
// The same sources build against any JarvisCore. When the JarvisCore beside this package has the optional
// `microphoneSuspended` claim (00ff77641 and later), the tests that exercise it are compiled in; against an older core
// (this branch's base) they are not, and nothing else changes. The check only reads a source file and defaults to off.
let voiceModels = URL(fileURLWithPath: Context.packageDirectory)
    .appendingPathComponent("../../Packages/JarvisCore/Sources/JarvisCore/Voice/VoiceModels.swift")
let coreHasMicrophoneClaim = (try? String(contentsOf: voiceModels, encoding: .utf8))?
    .contains("acceptsMicrophoneSuspended") ?? false

let package = Package(
    name: "LivePeerPrototype",
    platforms: [.iOS(.v26)],
    products: [.library(name: "LivePeerPrototype", targets: ["LivePeerPrototype"])],
    dependencies: [.package(path: "../../Packages/JarvisCore")],
    targets: [
        .target(name: "LivePeerPrototype", dependencies: [.product(name: "JarvisCore", package: "JarvisCore")]),
        .testTarget(
            name: "LivePeerPrototypeTests",
            dependencies: ["LivePeerPrototype", .product(name: "JarvisCore", package: "JarvisCore")],
            resources: [.copy("Fixtures")],
            swiftSettings: coreHasMicrophoneClaim ? [.define("JARVISCORE_MICROPHONE_CLAIM")] : []),
    ]
)
