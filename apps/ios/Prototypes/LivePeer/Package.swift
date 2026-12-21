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
// (this branch's base) they are not, and nothing else changes. The checks only read source files and default to off.
let voiceModels = URL(fileURLWithPath: Context.packageDirectory)
    .appendingPathComponent("../../Packages/JarvisCore/Sources/JarvisCore/Voice/VoiceModels.swift")
let coreHasMicrophoneClaim = (try? String(contentsOf: voiceModels, encoding: .utf8))?
    .contains("acceptsMicrophoneSuspended") ?? false
// The shared press API, in the three steps it reached JarvisCore. Each one only turns on code that uses it, so one
// session source builds against every core and the session has one path on each:
//  - JARVISCORE_PRESS_RECEIPT: `VoiceHeldPress`, `VoiceHeldPress.Scope` and `submit(draft:scope:)` (cc2865f52 and later).
//  - JARVISCORE_PRESS_CLAIM: `VoicePressClaim`, `VoicePressReceipt(...)` and `VoiceTypedInput.settle(_:epoch:)` (34ba94328, 97f26d956).
//  - JARVISCORE_DRAFT_ORIGIN: `VoiceTypedInput.DraftOrigin` and `VoiceTypedHandoff(pressTexts:)` (437c19cbb).
let voiceTypedInput = URL(fileURLWithPath: Context.packageDirectory)
    .appendingPathComponent("../../Packages/JarvisCore/Sources/JarvisCore/Voice/VoiceTypedInput.swift")
let voicePressReceipt = URL(fileURLWithPath: Context.packageDirectory)
    .appendingPathComponent("../../Packages/JarvisCore/Sources/JarvisCore/Voice/VoicePressReceipt.swift")
let pressReceiptSource = try? String(contentsOf: voicePressReceipt, encoding: .utf8)
let coreHasPressReceipt = pressReceiptSource != nil
let coreHasPressClaim = pressReceiptSource?.contains("struct VoicePressClaim") ?? false
let coreHasDraftOrigin = (try? String(contentsOf: voiceTypedInput, encoding: .utf8))?.contains("enum DraftOrigin") ?? false
let microphoneClaim: [SwiftSetting] = coreHasMicrophoneClaim ? [.define("JARVISCORE_MICROPHONE_CLAIM")] : []
let pressApi: [SwiftSetting] =
    (coreHasPressReceipt ? [.define("JARVISCORE_PRESS_RECEIPT")] : [])
    + (coreHasPressClaim ? [.define("JARVISCORE_PRESS_CLAIM")] : [])
    + (coreHasDraftOrigin ? [.define("JARVISCORE_DRAFT_ORIGIN")] : [])

let package = Package(
    name: "LivePeerPrototype",
    platforms: [.iOS(.v26)],
    products: [.library(name: "LivePeerPrototype", targets: ["LivePeerPrototype"])],
    dependencies: [.package(path: "../../Packages/JarvisCore")],
    targets: [
        // The entry client sends the claim, and the session submits with a scope and a draft origin, only when the core
        // has them, so the library carries the same defines as the tests.
        .target(
            name: "LivePeerPrototype",
            dependencies: [.product(name: "JarvisCore", package: "JarvisCore")],
            swiftSettings: microphoneClaim + pressApi),
        .testTarget(
            name: "LivePeerPrototypeTests",
            dependencies: ["LivePeerPrototype", .product(name: "JarvisCore", package: "JarvisCore")],
            resources: [.copy("Fixtures")],
            swiftSettings: microphoneClaim + pressApi),
    ]
)
