import CoreGraphics
import CoreVideo
import Foundation
import ImageIO
import LivePeerNativeAdapter
import LivePeerPrototype

/// The one file of the app that touches the WebRTC adapter. A Live call takes the microphone and speaker through
/// WebRTC's own audio unit, so Voice's capture engine must not run beside it: the call is refused while Voice is busy,
/// and Voice ends a running Live call before it starts (`LiveTrialModel.yieldToVoice`).
@MainActor
private final class LiveTrialAudio: LiveAudioHandoff {
    func liveWillTakeAudio() async throws {
        if VoiceScreenModel.shared.isVoiceBusy { throw LiveTrialError.voiceIsBusy }
    }

    // Voice's engine is never running while a Live call is, so there is nothing to give back.
    func liveDidReleaseAudio() {}
}

enum LiveTrialError: Error {
    case voiceIsBusy
}

/// Carries the screen into the call. The broadcast extension writes a JPEG of the screen into the container it shares
/// with the app (the hand-off Voice's screen share already uses); while the screen is the call's declared source, the
/// newest one is read a few times a second and handed to the call's screen feed, so the call sees the screen change as a
/// video track, with no turn and no snapshot sent as a message. The feed drops every frame until the call attaches its
/// screen track, and nothing runs while the screen is not being shared.
@MainActor
final class LiveTrialScreen {
    nonisolated private static let interval: Duration = .milliseconds(250)
    /// An unchanged screen is sent again this often, so the track never goes quiet while the broadcast is live.
    nonisolated private static let repeatAfter: Duration = .seconds(1)

    fileprivate let feed = LiveScreenFeed()
    private let bridge = VoiceScreenShareBridge()
    private var pump: Task<Void, Never>?
    // The broadcast is ended only when Dan asked this page to share the screen, never one that another screen began.
    private var claimed = false

    /// The system broadcast is running now.
    var isBroadcasting: Bool { bridge.isSharing }

    /// Dan asked this page to share the screen.
    func claim() { claimed = true }

    /// Frames flow until `stop()`. `onEnded` runs once if the broadcast ends on its own, which is how the system's red
    /// recording indicator ends it.
    func start(onEnded: @escaping @MainActor () -> Void) {
        pump?.cancel()
        let feed = feed
        let bridge = bridge
        pump = Task { [weak self] in
            let ended = await Task.detached(priority: .utility) { await Self.run(feed: feed, bridge: bridge) }.value
            guard ended, let self, !Task.isCancelled else { return }
            self.pump = nil
            onEnded()
        }
    }

    /// Stops the frames and, when this page asked for the screen, asks the broadcast to end. Safe when nothing runs.
    func stop() {
        pump?.cancel()
        pump = nil
        let owned = claimed
        claimed = false
        if owned, bridge.isSharing { bridge.requestStop() }
    }

    /// True when the broadcast ended by itself, false when the task was cancelled.
    nonisolated private static func run(feed: LiveScreenFeed, bridge: VoiceScreenShareBridge) async -> Bool {
        var previous: Data?
        var buffer: CVPixelBuffer?
        var sentAt = ContinuousClock.now
        while !Task.isCancelled {
            guard bridge.isSharing else { return true }
            if let frame = bridge.latestShareFrame() {
                if frame.jpeg != previous, let decoded = pixelBuffer(from: frame.jpeg) {
                    previous = frame.jpeg
                    buffer = decoded
                    sentAt = .now
                    feed.push(decoded, timestampNs: now())
                } else if let buffer, sentAt.duration(to: .now) >= repeatAfter {
                    sentAt = .now
                    feed.push(buffer, timestampNs: now())
                }
            }
            try? await Task.sleep(for: interval)
        }
        return false
    }

    nonisolated private static func now() -> Int64 {
        Int64(DispatchTime.now().uptimeNanoseconds)
    }

    nonisolated private static func pixelBuffer(from jpeg: Data) -> CVPixelBuffer? {
        guard let source = CGImageSourceCreateWithData(jpeg as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
        let attributes: [CFString: Any] = [
            kCVPixelBufferCGImageCompatibilityKey: true,
            kCVPixelBufferCGBitmapContextCompatibilityKey: true,
            kCVPixelBufferIOSurfacePropertiesKey: [String: Any](),
        ]
        var created: CVPixelBuffer?
        guard CVPixelBufferCreate(
            kCFAllocatorDefault, image.width, image.height, kCVPixelFormatType_32BGRA, attributes as CFDictionary, &created
        ) == kCVReturnSuccess, let buffer = created else { return nil }
        CVPixelBufferLockBaseAddress(buffer, [])
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        guard let context = CGContext(
            data: CVPixelBufferGetBaseAddress(buffer), width: image.width, height: image.height, bitsPerComponent: 8,
            bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
        ) else { return nil }
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        return buffer
    }
}

@MainActor
enum LiveTrialNative {
    /// `session` is read when a native event arrives, because the media is made before the session that owns it exists.
    /// `captureFailed` hears of a camera or screen that could not start before the session stops that share, so Dan is
    /// told why it ended.
    static func makeMedia(
        session: @escaping @MainActor () -> LivePeerSession?,
        screen: LiveTrialScreen,
        captureFailed: @escaping @MainActor (LiveShareSource) -> Void
    ) -> any LiveMedia {
        LiveNativeMedia(
            configuration: LiveNativeConfiguration(dataChannelLabel: LiveHostInputs.eventChannelLabel),
            handoff: LiveTrialAudio(),
            screenFeed: screen.feed,
            onEvent: { event in
                if case let .captureFailed(source) = event { captureFailed(source) }
                session()?.handleNative(event)
            }
        )
    }
}
