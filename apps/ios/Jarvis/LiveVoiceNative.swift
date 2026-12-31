import CoreGraphics
import CoreVideo
import Foundation
import ImageIO
import JarvisCore
import LivePeerNativeAdapter
import LivePeerPrototype
import SwiftUI
import UIKit

/// The camera a Live call is sending. Its preview is that same track and a flip keeps it, so there is never a second
/// capture.
@MainActor
protocol LiveCameraFeed: AnyObject {
    var canFlipCamera: Bool { get }
    /// The zoom choices of the camera that is sending and what it frames; nil until it runs.
    var cameraFraming: CameraFraming? { get }
    func makeCameraPreview(fills: Bool, onPictureSize: @escaping @MainActor (CGSize) -> Void) -> UIView
    func releaseCameraPreview(_ view: UIView)
    func flipCamera()
    func setCameraZoom(_ choice: CameraZoomChoice)
    /// Focuses where `point` of a preview view lies; false when nothing there can be focused.
    func focusCamera(at point: CGPoint, in view: UIView) -> Bool
}

extension LiveNativeMedia: LiveCameraFeed {}

/// The picture that is being sent in this call. Give it `.id(ObjectIdentifier(feed))`: a new call has a new feed.
struct LiveCameraPreview: UIViewRepresentable {
    let feed: any LiveCameraFeed
    var fills = false
    var onPictureSize: @MainActor (CGSize) -> Void = { _ in }
    /// The view that draws the picture, for a tap that arrives on a layer above it.
    var onView: (UIView) -> Void = { _ in }

    func makeCoordinator() -> Coordinator { Coordinator(feed: feed) }

    func makeUIView(context: Context) -> UIView {
        let view = context.coordinator.feed.makeCameraPreview(fills: fills, onPictureSize: onPictureSize)
        onView(view)
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        onView(uiView)
    }

    static func dismantleUIView(_ uiView: UIView, coordinator: Coordinator) {
        coordinator.feed.releaseCameraPreview(uiView)
    }

    @MainActor
    final class Coordinator {
        let feed: any LiveCameraFeed
        init(feed: any LiveCameraFeed) { self.feed = feed }
    }
}

/// The one file of the app that touches the WebRTC adapter. A Live call takes the microphone and speaker through
/// WebRTC's own audio unit, so Voice's Realtime capture engine must not run beside it. `VoiceScreenModel` starts only one
/// of the two for a call, and a Live call is refused while a Realtime call holds the microphone.
@MainActor
private final class LiveVoiceAudio: LiveAudioHandoff {
    func liveWillTakeAudio() async throws {
        if VoiceScreenModel.shared.isRealtimeBusy { throw LiveVoiceError.realtimeIsBusy }
    }

    // Voice's Realtime engine is never running while a Live call is, so there is nothing to give back.
    func liveDidReleaseAudio() {}
}

enum LiveVoiceError: Error {
    case realtimeIsBusy
}

/// Carries the screen into the call. The broadcast extension writes a JPEG of the screen into the container it shares
/// with the app (the hand-off Voice's screen share already uses); while the screen is the call's declared source, the
/// newest one is read a few times a second and handed to the call's screen feed, so the call sees the screen change as a
/// video track, with no turn and no snapshot sent as a message. The feed drops every frame until the call attaches its
/// screen track, and nothing runs while the screen is not being shared.
///
/// The call's screen share is a request that belongs to it alone (see `ScreenShareHandoff`): the broadcast the system
/// starts for it is seen, read and ended only through that request, and a broadcast that Chat, Voice or Control Center
/// began is never taken, read or ended here. Ending the request always reaches the extension, also before the broadcast
/// has started and also while the app is suspended.
@MainActor
final class LiveVoiceScreen {
    nonisolated private static let interval: Duration = .milliseconds(250)
    /// An unchanged screen is sent again this often, so the track never goes quiet while the broadcast is live.
    nonisolated private static let repeatAfter: Duration = .seconds(1)

    /// Whose system broadcast is running, if any one is.
    enum Occupant {
        case free
        /// An earlier Live request's, still ending: the sheet waits for it.
        case endingLive
        /// Chat, Voice or Control Center's: never taken, never ended here.
        case elsewhere
    }

    fileprivate let feed = LiveScreenFeed()
    private var pump: Task<Void, Never>?
    // The request this call made for the broadcast it asked Dan for; nil when none is open.
    private var bridge: VoiceScreenShareBridge?

    var occupant: Occupant {
        switch VoiceScreenShareBridge().runningOwner {
        case nil: .free
        case .live?: .endingLive
        case .general?: .elsewhere
        }
    }

    /// Dan's broadcast, the one made for this call's request, is running now.
    var isBroadcasting: Bool { bridge?.isSharing == true }

    /// Dan asked this call to share the screen: a new request is made, before the system's sheet is shown. A request
    /// left from before is ended first, so an old broadcast never carries on as this one.
    func begin() {
        stop()
        let next = VoiceScreenShareBridge(viewpoint: .live(requestID: UUID().uuidString))
        next.openRequest()
        bridge = next
    }

    /// Keeps the request current while Dan answers the sheet; the extension ends a broadcast whose app went quiet.
    func renew() { bridge?.renewRequest() }

    /// Frames flow until `stop()`. `onEnded` runs once if the broadcast ends on its own, which is how the system's red
    /// recording indicator ends it.
    func start(onEnded: @escaping @MainActor () -> Void) {
        pump?.cancel()
        guard let bridge else { return }
        let feed = feed
        pump = Task { [weak self] in
            let worker = Task.detached(priority: .utility) { await Self.run(feed: feed, bridge: bridge) }
            // The worker is its own task, so cancelling the pump is passed on: no frame and no renewal outlives `stop()`.
            let ended = await withTaskCancellationHandler { await worker.value } onCancel: { worker.cancel() }
            guard ended, let self, !Task.isCancelled else { return }
            self.pump = nil
            onEnded()
        }
    }

    /// Stops the frames and ends this call's request, whether its broadcast is running or the system has not started it
    /// yet. Only this call's own request is ended, never a broadcast another screen began. Safe when nothing runs.
    func stop() {
        pump?.cancel()
        pump = nil
        guard let bridge else { return }
        self.bridge = nil
        bridge.cancelRequest()
    }

    /// True when the broadcast ended by itself, false when the task was cancelled.
    nonisolated private static func run(feed: LiveScreenFeed, bridge: VoiceScreenShareBridge) async -> Bool {
        var previous: Data?
        var buffer: CVPixelBuffer?
        var sentAt = ContinuousClock.now
        while !Task.isCancelled {
            guard bridge.isSharing else { return true }
            bridge.renewRequest()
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
enum LiveVoiceNative {
    /// `session` is read when a native event arrives, because the media is made before the session that owns it exists.
    /// `captureFailed` hears of a camera or screen that could not start before the session stops that share, so Dan is
    /// told why it ended.
    static func makeMedia(
        session: @escaping @MainActor () -> LivePeerSession?,
        screen: LiveVoiceScreen,
        captureFailed: @escaping @MainActor (LiveShareSource) -> Void
    ) -> any LiveMedia & LiveCameraFeed {
        LiveNativeMedia(
            configuration: LiveNativeConfiguration(dataChannelLabel: LiveHostInputs.eventChannelLabel),
            handoff: LiveVoiceAudio(),
            screenFeed: screen.feed,
            onEvent: { event in
                if case let .captureFailed(source) = event { captureFailed(source) }
                session()?.handleNative(event)
            }
        )
    }
}
