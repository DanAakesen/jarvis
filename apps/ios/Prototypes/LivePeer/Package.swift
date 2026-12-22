// swift-tools-version: 6.2
import Foundation
import PackageDescription

// Offline prototype of the iPhone side of the experimental Live (WebRTC) broker contract.
// Depends on the in-repo JarvisCore by path, only to reuse its Voice typed-input types (VoiceTypedInput,
// VoiceTypedHandoff, VoiceServerMessage, VoiceClientMessage). No third-party package, no native WebRTC library, and
// not referenced by apps/ios/project.yml; JarvisCore itself is not changed.
// Run with `swift test` from this directory.
//
// One implementation, on the core that has the shared press API and the exact lookup of a press (ce0d755fa and later):
// `VoiceHeldPress` with its scope and launch origin, `VoicePressClaim`, `VoicePressReceipt` with its `dispatch`,
// `VoiceTypedInput.DraftOrigin`, `settle(_:epoch:)`, `VoiceTypedHandoff.Press` and `VoicePressCheck` with
// `StoredSubmissionExpectation` (`GET /conversation/submissions/{id}` read by the app). The session never matches a press by
// its words and keeps no matcher of its own, so there is no fallback for an older core, and a manifest that finds one says
// so instead of failing deep in the compiler. The checks only read source files.
let coreVoice = URL(fileURLWithPath: Context.packageDirectory)
    .appendingPathComponent("../../Packages/JarvisCore/Sources/JarvisCore/Voice")
func coreSource(_ name: String) -> String {
    (try? String(contentsOf: coreVoice.appendingPathComponent(name), encoding: .utf8)) ?? ""
}
guard coreSource("VoiceTypedHandoff.swift").contains("struct Press"),
      coreSource("VoicePressReceipt.swift").contains("let dispatch: ChatStoredSubmissionDispatch?"),
      coreSource("VoicePressReceipt.swift").contains("struct LaunchOrigin"),
      coreSource("VoiceSubmissionLookup.swift").contains("enum VoicePressCheck") else {
    fatalError("LivePeerPrototype needs the JarvisCore beside it to be ce0d755fa or later (VoicePressCheck, VoiceHeldPress.LaunchOrigin, VoicePressReceipt.dispatch and VoiceTypedHandoff.Press)")
}
// The optional `microphoneSuspended` claim (00ff77641 and later) switches on the tests that exercise it.
let coreHasMicrophoneClaim = coreSource("VoiceModels.swift").contains("acceptsMicrophoneSuspended")
let microphoneClaim: [SwiftSetting] = coreHasMicrophoneClaim ? [.define("JARVISCORE_MICROPHONE_CLAIM")] : []

let package = Package(
    name: "LivePeerPrototype",
    platforms: [.iOS(.v26)],
    products: [.library(name: "LivePeerPrototype", targets: ["LivePeerPrototype"])],
    dependencies: [.package(path: "../../Packages/JarvisCore")],
    targets: [
        // The entry client sends the microphone claim only when the core has it, so the library carries the same define as the tests.
        .target(
            name: "LivePeerPrototype",
            dependencies: [.product(name: "JarvisCore", package: "JarvisCore")],
            swiftSettings: microphoneClaim),
        .testTarget(
            name: "LivePeerPrototypeTests",
            dependencies: ["LivePeerPrototype", .product(name: "JarvisCore", package: "JarvisCore")],
            resources: [.copy("Fixtures")],
            swiftSettings: microphoneClaim),
    ]
)
