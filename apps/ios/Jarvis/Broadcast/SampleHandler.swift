import CoreImage
import ImageIO
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ReplayKit

final class SampleHandler: RPBroadcastSampleHandler {
    private let fileManager = FileManager.default
    private let context = CIContext()
    private var lastFrameTime: TimeInterval = 0
    private var heartbeat: DispatchSourceTimer?
    /// The live marker's content: this broadcast's unique token, so the app can tell this share's frames from those of
    /// any other or later share, and whose broadcast it is.
    private var marker = Data()
    /// The Live request this broadcast was started for, or nil for a general one (Chat, Voice, Control Center).
    private var liveRequestID: String?
    private let lock = NSLock()
    private var stopping = false

    private var isStopping: Bool {
        lock.lock()
        defer { lock.unlock() }
        return stopping
    }

    private func url(_ name: String, in containerURL: URL) -> URL {
        containerURL.appendingPathComponent(name)
    }

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        guard let containerURL = VoiceScreenShareContract.containerURL() else { return }
        let requestURL = url(VoiceScreenShareContract.requestFileName, in: containerURL)
        switch ScreenShareHandoff.start(for: ScreenShareHandoff.readRequest(at: requestURL), now: Date()) {
        case let .cancel(requestID):
            // The Live call ended before the system started this broadcast (the countdown, or the app was suspended).
            // Nothing is published, and the heartbeat asks again until the system has ended it.
            liveRequestID = requestID
            endBroadcast(in: containerURL)
            startHeartbeat(in: containerURL)
            return
        case let .adopt(requestID):
            liveRequestID = requestID
        case .general:
            liveRequestID = nil
        }
        // A blanket stop left from before is about an earlier broadcast, never this one.
        try? fileManager.removeItem(at: url(VoiceScreenShareContract.stopFileName, in: containerURL))
        try? fileManager.removeItem(at: url(VoiceScreenShareContract.frameFileName, in: containerURL))
        let owner = liveRequestID.map { ScreenShareHandoff.Owner.live(requestID: $0) } ?? .general
        marker = ScreenShareHandoff.Marker(token: UUID().uuidString, owner: owner).data
        try? marker.write(to: url(VoiceScreenShareContract.activeFileName, in: containerURL), options: .atomic)
        startHeartbeat(in: containerURL)
    }

    /// ReplayKit only delivers frames when the screen changes, and none at all while the screen is still or locked.
    /// This timer keeps the marker and the last frame fresh, so the app does not report "stopped" and Jarvis keeps
    /// receiving the unchanged screen, and it is where a stop is read, so a stop never waits for a frame.
    private func startHeartbeat(in containerURL: URL) {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + 1, repeating: VoiceScreenShareContract.heartbeatInterval)
        timer.setEventHandler { [weak self] in self?.heartbeatTick(in: containerURL) }
        heartbeat = timer
        timer.resume()
    }

    private func heartbeatTick(in containerURL: URL) {
        if isStopping {
            JarvisStopBroadcast(self)
            return
        }
        if stopRequested(in: containerURL) {
            endBroadcast(in: containerURL)
            return
        }
        let now = Date()
        for name in [VoiceScreenShareContract.activeFileName, VoiceScreenShareContract.frameFileName] {
            let fileURL = url(name, in: containerURL)
            if fileManager.fileExists(atPath: fileURL.path) {
                try? fileManager.setAttributes([.modificationDate: now], ofItemAtPath: fileURL.path)
            }
        }
    }

    /// A Live broadcast ends only for its own request: cancelled, replaced or no longer renewed. A blanket stop from
    /// Chat or Voice is not about it. A general broadcast ends on the blanket stop.
    private func stopRequested(in containerURL: URL) -> Bool {
        if let liveRequestID {
            let request = ScreenShareHandoff.readRequest(at: url(VoiceScreenShareContract.requestFileName, in: containerURL))
            return ScreenShareHandoff.shouldEnd(liveRequestID: liveRequestID, request: request, now: Date())
        }
        return fileManager.fileExists(atPath: url(VoiceScreenShareContract.stopFileName, in: containerURL).path)
    }

    /// Takes everything this broadcast published away first, then asks the system to end it: `broadcastFinished` is
    /// not certain to run after that, and the app must not see a broadcast that is going away.
    private func endBroadcast(in containerURL: URL) {
        lock.lock()
        stopping = true
        lock.unlock()
        cleanUp(in: containerURL)
        JarvisStopBroadcast(self)
    }

    private func cleanUp(in containerURL: URL) {
        for name in [
            VoiceScreenShareContract.activeFileName,
            VoiceScreenShareContract.stopFileName,
            VoiceScreenShareContract.frameFileName,
        ] {
            try? fileManager.removeItem(at: url(name, in: containerURL))
        }
        if let liveRequestID {
            ScreenShareHandoff.removeRequest(
                id: liveRequestID,
                at: url(VoiceScreenShareContract.requestFileName, in: containerURL)
            )
        }
    }

    override func broadcastFinished() {
        heartbeat?.cancel()
        heartbeat = nil
        guard let containerURL = VoiceScreenShareContract.containerURL() else { return }
        cleanUp(in: containerURL)
    }

    override func processSampleBuffer(
        _ sampleBuffer: CMSampleBuffer,
        with sampleBufferType: RPSampleBufferType
    ) {
        guard sampleBufferType == .video, !isStopping,
              let containerURL = VoiceScreenShareContract.containerURL() else {
            return
        }
        let now = Date.timeIntervalSinceReferenceDate
        guard now - lastFrameTime >= VoiceScreenShareContract.frameInterval,
              let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
            return
        }
        lastFrameTime = now
        if stopRequested(in: containerURL) {
            endBroadcast(in: containerURL)
            return
        }
        try? marker.write(to: url(VoiceScreenShareContract.activeFileName, in: containerURL), options: .atomic)
        // A broadcast can start in Control Center while Messages or Contacts is already on screen.
        // Keep its ownership and heartbeat intact, but publish no private frames, even before the app polls.
        let review = ScreenShareHandoff.PrivateReview(container: containerURL)
        guard !review.active else { return }
        let image = CIImage(cvPixelBuffer: pixelBuffer)
        let scale = min(
            1,
            VoiceScreenShareContract.maximumFrameWidth / image.extent.width,
            VoiceScreenShareContract.maximumFrameHeight / image.extent.height
        )
        let scaledImage = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        guard let jpeg = context.jpegRepresentation(
            of: scaledImage,
            colorSpace: CGColorSpaceCreateDeviceRGB(),
            options: [
                CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String):
                    VoiceScreenShareContract.jpegQuality
            ]
        ),
              jpeg.count <= VoiceScreenShareContract.maximumFrameBytes, !review.active else {
            return
        }
        try? jpeg.write(
            to: containerURL.appendingPathComponent(VoiceScreenShareContract.frameFileName),
            options: .atomic
        )
    }
}
