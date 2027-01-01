// swift-tools-version: 6.2
import PackageDescription

// Prototype-only native adapter: a `LiveMedia` over stasel/WebRTC. Not referenced by apps/ios/project.yml, not part of
// the portable LivePeerPrototype package (so `swift test` one level up still builds on any host), and every source
// file is wrapped in `#if canImport(WebRTC)`. The binary is pinned to an exact version and is fetched by SwiftPM at
// resolve time, never vendored. It compiles only for iOS. It has had one unsigned Simulator compile (Actions run
// 50705108915, scratch commit b5995a7f4); nothing here has been built for a device or run (see LiveNativeMedia.swift).
//
// Dependency record for stasel/WebRTC 159.0.0, from read-only checks of the published artifact and repository.
// Source and build (provenance, kept apart from the checksum below):
//  - Tag 159.0.0 is commit bd2581ba9b7303ce058fc29bf8b387736991a930 (GitHub-verified signature, "Updated files for
//    release M159"); Package.resolved holds the same revision, and the Simulator compile resolved it.
//  - The release notes name WebRTC branch-heads/8154 at e4a7ca72d35873b589b3b5cb85bb016c60b2534d, which googlesource
//    shows as a genuine Google M159 cherry-pick. The binary was built by stasel's workflow webrtc-release.yml (run
//    48454912169, scheduled, success) from upstream source with the maintainer's own flags (H.265 and VP9 on,
//    ios_deployment_target 12.0, signing off). It is "upstream source, community build", not an unmodified Google build.
//  - There is NO build attestation for the asset (the attestations API has none), so nothing cryptographically links
//    the zip to that run. The link rests on one maintainer, a bot-published release and matching timestamps.
// Checksum (integrity only, not provenance): the binaryTarget pins checksum 34c3be7f...ffa7 for
//  WebRTC-M159.xcframework.zip; the GitHub asset digest and the release notes carry the same value, and SwiftPM verifies
//  it on download. It proves the file is the one the manifest names, not who built it or from what.
// Licence: BSD-3-Clause (the repository's) plus Google's WebRTC BSD-3-Clause notice, which the zip also ships as
//  LICENSE. Binary redistribution must reproduce both notices (an in-app acknowledgements entry) and may not use the
//  names to endorse. The H.265/H.264 build flags raise a codec-patent question for Dan, not settled here.
// iOS device slice (artifact metadata only, never built or run here): the xcframework lists ios-arm64 (a dynamic
//  Mach-O, arm64, platform iOS, minos 12.0, SDK 26.5), the arm64 and x86_64 Simulator, Mac Catalyst and macOS. The
//  device slice is unsigned and is signed when Xcode embeds it; the Simulator slice is ad-hoc signed. Each slice ships a
//  privacy manifest (required-reason API entries for system boot time and file timestamps, no tracking, no collected
//  data), which does not replace the app's own microphone, camera and screen-share disclosures.
// Risks still open: device-slice build and run; Swift 6 language mode (this target is Swift 5 because the Objective-C
//  headers carry no Sendable annotations); a dynamic framework embedded next to the app's extensions; signing at embed
//  and archive; App Privacy disclosures for audio and video sent to the Live relay; whether platform-default ICE with no
//  TURN connects on a real network (P3); and every provider assumption P1 to P8. None of this is production readiness.
// Smallest production join (Dan's, outside the release round, no project.yml change made here): the host builds
//  `LivePeerSession` over `LiveNativeMedia(configuration: LiveNativeConfiguration(dataChannelLabel:
//  LiveHostInputs.eventChannelLabel))`, a `LiveBroker` on the authenticated Jarvis host channel, the Voice audio
//  handoff and typed channel, and the continuity owner's History matcher. The next dependency on the authenticated Live
//  entry is that host channel for controls and the ready stamp (jarvisSessionId, grantId, epoch), then the ICE decision.
let package = Package(
    name: "LivePeerNativeAdapter",
    platforms: [.iOS(.v26)],
    products: [.library(name: "LivePeerNativeAdapter", targets: ["LivePeerNativeAdapter"])],
    dependencies: [
        .package(path: ".."),
        .package(path: "../../../Packages/JarvisCore"),
        .package(url: "https://github.com/stasel/WebRTC.git", exact: "159.0.0"),
    ],
    targets: [
        .target(
            name: "LivePeerNativeAdapter",
            dependencies: [
                .product(name: "JarvisCore", package: "JarvisCore"),
                .product(name: "LivePeerPrototype", package: "LivePeer"),
                .product(name: "WebRTC", package: "WebRTC"),
            ],
            // The library's Objective-C headers carry no Sendable annotations.
            swiftSettings: [.swiftLanguageMode(.v5)]),
    ]
)
