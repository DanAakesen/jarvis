#if canImport(WebRTC)
import AVFoundation
import Foundation
import JarvisCore
import LivePeerPrototype
import OSLog
import UIKit
import WebRTC

// A `LiveMedia` over stasel/WebRTC 159.0.0 (unmodified upstream build, pinned in Package.swift).
//
// Checked: every WebRTC symbol used here was read in the 159.0.0 ios-arm64 headers (names, argument labels, nullability,
// which delegate methods are required), and one unsigned Simulator build (arm64 and x86_64, Swift language mode 5,
// Actions run 50705108915 on scratch commit b5995a7f4) resolved 159.0.0 and compiled this file with no diagnostics
// under Prototypes/LivePeer. This file's text has changed since only in comments, apart from `videoFlowSample()`, the
// `videoTrackState()` that reads the sender's track (`readyState`, `isEnabled`), the statistics helpers at the end,
// and the camera preview and flip code (`RTCMTLVideoView`, `add(_:)`/`remove(_:)` on the track), which have never been
// compiled against the library and were checked only for syntax (their names, labels and nullability follow the
// library's published headers, not the 159.0.0 slice). Not checked, and nothing below has run: a device-slice build,
// Swift 6 language mode, manual audio ownership on a device, interruption and route behaviour, camera switching,
// ReplayKit and the data channel. A Simulator compile is not production readiness. Treat every behaviour comment as
// the header's claim, not a measurement.
//
// What this adapter decides, and what it leaves to the host:
// - Audio. It puts the library in manual audio mode (`useManualAudio`) with the audio unit off until the broker's
//   answer is applied, so connecting, a refused call and an early End never start the microphone. The one thing it
//   does to AVAudioSession itself is move a bare iPhone from the earpiece to the loudspeaker, by the same
//   `VoiceLoudspeakerRule` as Realtime Voice; `LiveAudioHandoff` is where the host stops Voice's capture engine before
//   the audio unit starts and takes the session back after it stopped. Activation happens before the library starts its
//   voice unit, which can move the route again and has no callback, so the call's statistics are read until they show
//   audio running and the output is checked once more. That start is logged as one content-free line
//   (`LiveAudioStart.summary`).
// - Events. The library reports route changes, media-services loss, connection state and raw data-channel messages.
//   They are passed on as `LiveNativeEvent`; `LivePeerSession.handleNative(_:)` is the proposed mapping.
//   Interruptions come from one process-wide source the session follows (`followAudioInterruption`).
//   Whether Dan can be heard is reported separately (`onSendReadiness`): the connection is up and the statistics show
//   audio packets going out.
// - It does not decode data-channel messages, name provider events or decide what a speech segment is.

/// One STUN or TURN server. The broker issues none (the fixture's `hostInputs.iceConfiguration`), so the default
/// configuration has none and the platform's defaults apply. A server-issued credential would be a new client contract.
public struct LiveIceServer: Sendable {
    public var urls: [String]
    public var username: String?
    public var credential: String?

    public init(urls: [String], username: String? = nil, credential: String? = nil) {
        self.urls = urls
        self.username = username
        self.credential = credential
    }
}

public struct LiveNativeConfiguration: Sendable {
    /// The label of the one data channel in the offer, or nil for none. The host passes `LiveHostInputs.eventChannelLabel`
    /// (`oai-events`, named by the shared fixture's `hostInputs`); the broker does not enforce it, and the channel only
    /// receives events, so this adapter never sends on it.
    public var dataChannelLabel: String?
    public var iceServers: [LiveIceServer]
    /// The contract has one `connect(offerSDP:)` and no candidate trickle, so the offer waits for ICE gathering.
    public var iceGatheringTimeout: Duration
    public var cameraPosition: AVCaptureDevice.Position
    public var cameraFramesPerSecond: Int
    /// How long `close()` waits for the library to say its audio unit stopped before the host gets audio back.
    public var audioStopTimeout: Duration

    public init(
        dataChannelLabel: String?,
        iceServers: [LiveIceServer] = [],
        iceGatheringTimeout: Duration = .seconds(3),
        cameraPosition: AVCaptureDevice.Position = .back,
        cameraFramesPerSecond: Int = 15,
        audioStopTimeout: Duration = .seconds(1)
    ) {
        self.dataChannelLabel = dataChannelLabel
        self.iceServers = iceServers
        self.iceGatheringTimeout = iceGatheringTimeout
        self.cameraPosition = cameraPosition
        self.cameraFramesPerSecond = cameraFramesPerSecond
        self.audioStopTimeout = audioStopTimeout
    }
}

public enum LiveNativeConnectionState: Sendable { case new, connecting, connected, disconnected, failed, closed }

/// What the library reports, in the order it happened. Delivered on the main actor, never after `close()`.
public enum LiveNativeEvent: Sendable {
    case audioRouteChanged(AVAudioSession.RouteChangeReason)
    case audioMediaServicesLost
    case audioMediaServicesReset
    case connection(LiveNativeConnectionState)
    case dataChannel(open: Bool)
    /// Raw, uninterpreted. Whether the broker or the model sends anything here is a contract question.
    case dataMessage(Data, isBinary: Bool)
    /// The source could not start (no camera permission, no device or format, or the capturer failed).
    case captureFailed(LiveShareSource)
}

public enum LiveNativeError: Error, Equatable {
    case closed
    case offerAlreadyMade
    case peerConnectionUnavailable
    case transceiverUnavailable
    case dataChannelUnavailable
    case noLocalDescription
    case noIceCandidates
}

/// The host side of audio ownership. Voice's engine and WebRTC's audio unit must never run together: two microphones.
@MainActor
public protocol LiveAudioHandoff: AnyObject {
    /// Called once the broker accepted the call and before the audio unit starts. Return after Voice's capture engine
    /// is stopped and its audio session released. Throwing ends the call as a local failure.
    func liveWillTakeAudio() async throws
    /// Called after the audio unit stopped (or after `audioStopTimeout`), unless a newer call already took audio. It can
    /// follow a take that failed or was cut short, so it must be safe when nothing was held.
    func liveDidReleaseAudio()
}

/// Screen frames pushed by the host's capture owner (a ReplayKit broadcast or an in-app recorder). The library ships no
/// screen capturer. Frames are dropped unless the session has attached the screen source.
public final class LiveScreenFeed: @unchecked Sendable {
    private let lock = NSLock()
    private var capturer: RTCVideoCapturer?

    public init() {}

    fileprivate func attach(_ capturer: RTCVideoCapturer?) {
        lock.withLock { self.capturer = capturer }
    }

    /// Safe to call from the capture queue.
    public func push(_ pixelBuffer: CVPixelBuffer, timestampNs: Int64) {
        guard let capturer = lock.withLock({ capturer }), let delegate = capturer.delegate else { return }
        let frame = RTCVideoFrame(buffer: RTCCVPixelBuffer(pixelBuffer: pixelBuffer), rotation: ._0, timeStampNs: timestampNs)
        delegate.capturer(capturer, didCapture: frame)
    }
}

@MainActor
public final class LiveNativeMedia: LiveMedia {
    private let configuration: LiveNativeConfiguration
    private var handoff: LiveAudioHandoff?
    private let screenFeed: LiveScreenFeed?
    private let onEvent: @MainActor (LiveNativeEvent) -> Void
    private let bridge = LiveNativeBridge()

    private var factory: RTCPeerConnectionFactory?
    private var peer: RTCPeerConnection?
    private var dataChannel: RTCDataChannel?
    private var microphone: RTCAudioTrack?
    private var videoSender: RTCRtpSender?
    private var cameraSource: RTCVideoSource?
    private var cameraTrack: RTCVideoTrack?
    private var cameraCapturer: RTCCameraVideoCapturer?
    private var cameraFrames: LiveCameraFrames?
    // The device that is sending, once its capture has started.
    private var cameraDevice: AVCaptureDevice?
    // Which camera Dan has and his zoom on it, kept for a restart in this call.
    private var cameraSelection: CameraSelection<AVCaptureDevice.Position>
    private var cameraRun = 0
    private var cameraInterruptions: [any NSObjectProtocol] = []
    private var previews: [RTCMTLVideoView] = []
    // The views hold their delegate weakly.
    private var previewSizes: [ObjectIdentifier: LivePreviewSize] = [:]
    private var screenSource: RTCVideoSource?
    private var screenTrack: RTCVideoTrack?

    private var closed = false
    // The session holds the microphone right after creating this object, so a new call starts held.
    private var micEnabled = false
    private var playbackEnabled = true
    private var tookAudio = false
    private var audioReleased = false
    private var released = false
    private var audioTake = 0
    // Audio belongs to the newest call that took it. An older call closing late must not stop or hand back its audio.
    private static var latestAudioTake = 0
    private var audioStart = LiveAudioStart()
    private var audioWatch: Task<Void, Never>?
    private var audioStartLogged = false
    private static let audioLog = Logger(subsystem: "com.danaakesen.jarvis", category: "LiveAudio")
    public var onSendReadiness: (@MainActor (LiveSendReadiness) -> Void)?
    private var readiness = LiveSendReadiness()
    private var readinessWatch: Task<Void, Never>?
    private var unfollowInterruption: (@MainActor () -> Void)?

    public init(
        configuration: LiveNativeConfiguration,
        handoff: LiveAudioHandoff?,
        screenFeed: LiveScreenFeed? = nil,
        onEvent: @escaping @MainActor (LiveNativeEvent) -> Void
    ) {
        self.configuration = configuration
        self.cameraSelection = CameraSelection(side: configuration.cameraPosition)
        self.handoff = handoff
        self.screenFeed = screenFeed
        self.onEvent = onEvent
        bridge.emit = { [weak self] event in
            // The library calls from its own threads; the main queue keeps the order they happened in.
            DispatchQueue.main.async { [weak self] in MainActor.assumeIsolated { self?.deliver(event) } }
        }
    }

    // MARK: LiveMedia

    public func followAudioInterruption(_ follower: @escaping @MainActor (Bool) -> Void) {
        stopFollowingInterruption()
        unfollowInterruption = LiveSystemAudio.interruption.follow { [weak self] held in
            guard let self, !self.closed, !self.released else { return }
            if !held, self.tookAudio {
                // The library restarts its voice unit after this, so the output is checked again once audio runs.
                self.audioStart.interruptionEnded()
                self.watchAudioStart()
            }
            // Readiness moves before the session hears of it, so nothing reads a stale "can be heard".
            if held || self.tookAudio { self.awaitFreshAudio() }
            follower(held)
        }
    }

    private func stopFollowingInterruption() {
        unfollowInterruption?()
        unfollowInterruption = nil
    }

    public func awaitFreshAudio() { updateReadiness { $0.awaitAudio() } }

    public func makeOffer(withVideo: Bool) async throws -> String {
        guard !closed else { throw LiveNativeError.closed }
        guard peer == nil else { throw LiveNativeError.offerAlreadyMade }

        // Manual audio before the factory exists: the header says the audio unit then stays stopped until enabled.
        let audio = RTCAudioSession.sharedInstance()
        audio.useManualAudio = true
        audio.isAudioEnabled = false
        audio.add(bridge)

        let factory = RTCPeerConnectionFactory()
        self.factory = factory
        let rtc = RTCConfiguration()
        rtc.sdpSemantics = .unifiedPlan
        rtc.continualGatheringPolicy = .gatherOnce
        rtc.iceServers = configuration.iceServers.map {
            RTCIceServer(urlStrings: $0.urls, username: $0.username, credential: $0.credential)
        }
        guard let peer = factory.peerConnection(
            with: rtc,
            constraints: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil),
            delegate: bridge)
        else { throw LiveNativeError.peerConnectionUnavailable }
        self.peer = peer

        let source = factory.audioSource(with: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil))
        let track = factory.audioTrack(with: source, trackId: "live-audio")
        track.isEnabled = micEnabled
        microphone = track
        let audioInit = RTCRtpTransceiverInit()
        audioInit.direction = .sendRecv
        guard peer.addTransceiver(with: track, init: audioInit) != nil else { throw LiveNativeError.transceiverUnavailable }

        if withVideo {
            // Only the device sends frames. Whether the broker answers it sendonly-compatible is a join check.
            let videoInit = RTCRtpTransceiverInit()
            videoInit.direction = .sendOnly
            guard let transceiver = peer.addTransceiver(of: .video, init: videoInit) else {
                throw LiveNativeError.transceiverUnavailable
            }
            videoSender = transceiver.sender
        }

        if let label = configuration.dataChannelLabel {
            let channelConfiguration = RTCDataChannelConfiguration()
            channelConfiguration.isOrdered = true
            guard let channel = peer.dataChannel(forLabel: label, configuration: channelConfiguration) else {
                throw LiveNativeError.dataChannelUnavailable
            }
            channel.delegate = bridge
            dataChannel = channel
        }

        let offer = try await createOffer(peer)
        guard !closed else { throw LiveNativeError.closed }
        try await setLocalDescription(peer, offer)
        guard !closed else { throw LiveNativeError.closed }

        let deadline = ContinuousClock.now.advanced(by: configuration.iceGatheringTimeout)
        while peer.iceGatheringState != .complete, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(50))
            guard !closed else { throw LiveNativeError.closed }
        }
        guard let sdp = peer.localDescription?.sdp else { throw LiveNativeError.noLocalDescription }
        guard sdp.contains("a=candidate") else { throw LiveNativeError.noIceCandidates }
        audioStart.mark(.offerReady)
        return sdp
    }

    public func apply(answer: String) async throws {
        guard !closed, let peer else { throw LiveNativeError.closed }
        try await setRemoteDescription(peer, RTCSessionDescription(type: .answer, sdp: answer))
        guard !closed else { throw LiveNativeError.closed }
        audioStart.mark(.answerApplied)
        applyPlayback()

        // Only an accepted call reaches here, so a refusal or an early End never touched Voice or the microphone.
        Self.latestAudioTake += 1
        audioTake = Self.latestAudioTake
        tookAudio = true
        try await handoff?.liveWillTakeAudio()
        guard !closed else { throw LiveNativeError.closed }
        RTCAudioSession.sharedInstance().isAudioEnabled = true
        audioStart.mark(.audioEnabled)
        watchAudioStart()
        watchSending()
    }

    public func setMicrophoneEnabled(_ enabled: Bool) {
        micEnabled = enabled
        microphone?.isEnabled = enabled
    }

    public func setRemotePlaybackEnabled(_ enabled: Bool) {
        playbackEnabled = enabled
        applyPlayback()
    }

    public func attachVideo(_ source: LiveShareSource) {
        guard !closed, let factory, let videoSender else { return deliver(.captureFailed(source)) }
        stopCamera()
        screenFeed?.attach(nil)
        switch source {
        case .camera: startCamera(factory, videoSender)
        case .screen: startScreen(factory, videoSender)
        }
    }

    public func detachVideo() {
        stopCamera()
        screenFeed?.attach(nil)
        videoSender?.track = nil
    }

    /// The camera's picture as the library counts it: frames the camera handed over, frames encoded and video bytes sent,
    /// with the state of the sender's track at the moment of the reading. Counts and one state only. Nil when the call is
    /// closed, has no video sender or the library does not answer in time.
    public func videoFlowSample() async -> LiveVideoFlowSample? {
        guard !closed, videoSender != nil, let peer else { return nil }
        guard let records = await readStatistics(peer), !closed else { return nil }
        var sample = LiveVideoFlowSample(records)
        sample.track = videoTrackState()
        return sample
    }

    private func videoTrackState() -> LiveVideoTrackState {
        guard let track = videoSender?.track else { return .detached }
        if track.readyState == .ended { return .ended }
        return track.isEnabled ? .live : .disabled
    }

    /// Stops the call's audio and hands it back while the peer connection stays up. The session calls this the moment Dan
    /// ends the call and then holds the peer until the host has heard the hangup, so the microphone never outlives the
    /// call's end. `close()` after it finds nothing left to release.
    public func releaseAudio() {
        guard !closed else { return }
        // The call is over for the session already. A peer held for the host to hear the hangup says nothing more: it fails or
        // closes when the host closes the provider call, and a newer call that reuses the session must not end for it.
        released = true
        stopFollowingInterruption()
        stopWatchingAudio()
        stopWatchingSending()
        guard tookAudio else { return }
        tookAudio = false
        let newest = audioTake == Self.latestAudioTake
        // Only the newest call's release waits for the audio unit to stop, and that wait owns the bridge until it does.
        audioReleased = newest
        if newest { RTCAudioSession.sharedInstance().isAudioEnabled = false }
        finishAudio(tookAudio: true)
    }

    public func close() {
        guard !closed else { return }
        closed = true
        stopFollowingInterruption()
        stopWatchingAudio()
        stopWatchingSending()
        // Audio first: the microphone is the part Dan can see (the indicator) and must not outlive the call.
        let tookAudio = self.tookAudio
        self.tookAudio = false
        if tookAudio, audioTake == Self.latestAudioTake { RTCAudioSession.sharedInstance().isAudioEnabled = false }
        stopCamera()
        screenFeed?.attach(nil)
        videoSender?.track = nil
        dataChannel?.delegate = nil
        dataChannel?.close()
        peer?.close()
        microphone = nil
        videoSender = nil
        dataChannel = nil
        previews.forEach { cameraTrack?.remove($0) }
        previews.removeAll()
        previewSizes.removeAll()
        cameraTrack = nil
        cameraSource = nil
        screenTrack = nil
        screenSource = nil
        peer = nil
        factory = nil
        finishAudio(tookAudio: tookAudio)
    }

    // MARK: Audio

    private func finishAudio(tookAudio: Bool) {
        let audio = RTCAudioSession.sharedInstance()
        let bridge = bridge
        let take = audioTake
        let handoff = handoff
        self.handoff = nil
        guard tookAudio, take == Self.latestAudioTake else {
            // Audio that was already released owns its bridge until the unit has stopped.
            if !audioReleased { audio.remove(bridge) }
            return
        }
        let timeout = configuration.audioStopTimeout
        Task { @MainActor in
            // The library stops its audio unit on its own thread after `isAudioEnabled = false`. Handing the session
            // back before that is the second-microphone case, so wait for its say-so, bounded.
            let deadline = ContinuousClock.now.advanced(by: timeout)
            while bridge.isAudioRunning, ContinuousClock.now < deadline {
                try? await Task.sleep(for: .milliseconds(20))
            }
            audio.remove(bridge)
            if take == Self.latestAudioTake { handoff?.liveDidReleaseAudio() }
        }
    }

    private func applyPlayback() {
        // A disabled remote audio track plays nothing; the header-level claim, unverified on a device.
        peer?.transceivers.filter { $0.mediaType == .audio }.forEach { $0.receiver.track?.isEnabled = playbackEnabled }
    }

    /// Reads the call's own statistics until audio is shown running and Jarvis has sounded, at most a minute.
    private func watchAudioStart() {
        audioWatch?.cancel()
        audioWatch = Task { [weak self] in
            let deadline = ContinuousClock.now.advanced(by: .seconds(60))
            while !Task.isCancelled, ContinuousClock.now < deadline {
                guard await self?.readAudioStart() == true else { break }
                try? await Task.sleep(for: .milliseconds(200))
            }
            if !Task.isCancelled { self?.logAudioStart() }
        }
    }

    /// False once there is nothing left to read, or a newer call owns the audio.
    private func readAudioStart() async -> Bool {
        guard !closed, !released, let peer else { return false }
        let records = await readStatistics(peer)
        guard !closed, !released, !Task.isCancelled, audioTake == Self.latestAudioTake else { return false }
        if let records, audioStart.read(records, output: liveAudioOutput()) { bridge.audioUnitProvenRunning() }
        return !audioStart.isSettled
    }

    private func stopWatchingAudio() {
        audioWatch?.cancel()
        audioWatch = nil
        logAudioStart()
    }

    private func logAudioStart() {
        guard !audioStartLogged, audioStart.times[.audioEnabled] != nil else { return }
        audioStartLogged = true
        if let activatedAt = bridge.activatedAt { audioStart.mark(.sessionActive, at: activatedAt) }
        Self.audioLog.notice("Live audio start ms \(self.audioStart.summary, privacy: .public)")
    }

    // MARK: Send readiness

    private func updateReadiness(_ change: (inout LiveSendReadiness) -> Void) {
        var next = readiness
        change(&next)
        if next != readiness {
            readiness = next
            onSendReadiness?(next)
        }
        watchSending()
    }

    /// Reads the call's statistics while the transport is up and no audio is yet seen going out. The session bounds
    /// the wait.
    private func watchSending() {
        guard readinessWatch == nil, tookAudio, !closed, !released, readiness.isConnected, !readiness.isSending else {
            return
        }
        readinessWatch = Task { [weak self] in
            var reads = 0
            while !Task.isCancelled, await self?.readSending() == true {
                reads += 1
                try? await Task.sleep(for: .milliseconds(reads < 30 ? 100 : 500))
            }
            if !Task.isCancelled { self?.readinessWatch = nil }
        }
    }

    /// False once there is nothing left to wait for.
    private func readSending() async -> Bool {
        guard !closed, !released, let peer, readiness.isConnected, !readiness.isSending else { return false }
        let generation = readiness.generation
        let records = await readStatistics(peer)
        guard !closed, !released, !Task.isCancelled else { return false }
        if let records { updateReadiness { $0.read(records, generation: generation) } }
        return readiness.isConnected && !readiness.isSending
    }

    private func stopWatchingSending() {
        readinessWatch?.cancel()
        readinessWatch = nil
    }

    // MARK: Video

    private func startCamera(_ factory: RTCPeerConnectionFactory, _ sender: RTCRtpSender) {
        guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized,
              let choice = Self.cameraChoice(
                  position: cameraSelection.target.side, framesPerSecond: configuration.cameraFramesPerSecond)
        else { return deliver(.captureFailed(.camera)) }
        let source = cameraSource ?? factory.videoSource()
        cameraSource = source
        let track = cameraTrack ?? factory.videoTrack(with: source, trackId: "live-camera")
        if cameraTrack == nil { previews.forEach { track.add($0) } }
        cameraTrack = track
        let frames = LiveCameraFrames(source: source) { [weak self] in
            DispatchQueue.main.async { [weak self] in MainActor.assumeIsolated { self?.applyCameraZoom() } }
        }
        let capturer = RTCCameraVideoCapturer(delegate: frames)
        cameraFrames = frames
        cameraCapturer = capturer
        // Jarvis Camera can reframe the shared device while this capture is paused, so nothing goes until the call's zoom
        // is applied again. The hold runs on the posting thread, ahead of any frame.
        let center = NotificationCenter.default
        cameraInterruptions = [
            center.addObserver(
                forName: AVCaptureSession.wasInterruptedNotification, object: capturer.captureSession, queue: nil
            ) { [weak frames] _ in frames?.hold() },
            center.addObserver(
                forName: AVCaptureSession.interruptionEndedNotification, object: capturer.captureSession, queue: .main
            ) { [weak self] _ in MainActor.assumeIsolated { self?.applyCameraZoom() } },
        ]
        sender.track = track
        run(capturer, choice)
    }

    private func run(_ capturer: RTCCameraVideoCapturer, _ choice: CameraChoice) {
        cameraRun += 1
        let run = cameraRun
        cameraDevice = nil
        cameraFrames?.reset()
        startCapture(capturer, choice) { [weak self] failed in
            DispatchQueue.main.async { [weak self] in
                MainActor.assumeIsolated { self?.cameraStarted(capturer, choice, run: run, failed: failed) }
            }
        }
    }

    private func cameraStarted(_ capturer: RTCCameraVideoCapturer, _ choice: CameraChoice, run: Int, failed: Bool) {
        guard !closed, cameraCapturer === capturer, run == cameraRun else { return }
        // The library reports a start even when its session did not take the new input, and the old one would go on.
        let input = capturer.captureSession.inputs.first as? AVCaptureDeviceInput
        guard !failed, input?.device.uniqueID == choice.device.uniqueID else { return cameraFailed(capturer) }
        cameraDevice = choice.device
        cameraSelection.started()
        CameraDevice.resetFocus(choice.device)
        applyCameraZoom()
    }

    private func cameraFailed(_ capturer: RTCCameraVideoCapturer) {
        guard !closed, cameraCapturer === capturer else { return }
        stopCamera()
        videoSender?.track = nil
        deliver(.captureFailed(.camera))
    }

    private func stopCamera() {
        // A switch that never ran leaves the side and zoom as they were.
        cameraSelection.failed()
        cameraInterruptions.forEach { NotificationCenter.default.removeObserver($0) }
        cameraInterruptions = []
        cameraCapturer?.stopCapture()
        cameraCapturer = nil
        cameraFrames = nil
        cameraDevice = nil
    }

    public var canFlipCamera: Bool {
        let positions = Set(RTCCameraVideoCapturer.captureDevices().map(\.position))
        return positions.contains(.front) && positions.contains(.back)
    }

    /// Moves the running capturer to the other camera at 1×: the same track keeps sending and no second capture starts.
    public func flipCamera() {
        guard !closed, let capturer = cameraCapturer else { return }
        let position: AVCaptureDevice.Position = cameraSelection.target.side == .back ? .front : .back
        guard let choice = Self.cameraChoice(position: position, framesPerSecond: configuration.cameraFramesPerSecond)
        else { return }
        cameraSelection.switching(to: position)
        run(capturer, choice)
    }

    /// The zoom choices of the camera that is sending and what it frames, read from the device itself.
    public var cameraFraming: CameraFraming? {
        cameraDevice.map { CameraDevice.framing(of: $0, requested: cameraSelection.running.zoom) }
    }

    /// Changes what is sent without restarting the capture. Frames are held until the camera has taken it, and what the
    /// sending camera can frame never rewrites a tapped choice.
    public func setCameraZoom(_ choice: CameraZoomChoice) {
        guard !closed, let cameraDevice, let cameraFrames,
              let zoom = choice.zoom(in: cameraDevice.zoomRange, held: cameraFrames.isHeld)
        else { return }
        cameraSelection.choose(zoom: zoom)
        applyCameraZoom()
    }

    private func applyCameraZoom() {
        guard let cameraDevice, let cameraFrames, let session = cameraCapturer?.captureSession else { return }
        cameraFrames.apply(cameraSelection.running.zoom, to: cameraDevice, of: session)
    }

    /// Focuses where `point` of one of this call's preview views lies. False outside the picture, or when the camera
    /// cannot focus there.
    public func focusCamera(at point: CGPoint, in view: UIView) -> Bool {
        guard let cameraDevice, let cameraFrames, let preview = previewSizes[ObjectIdentifier(view)],
              let picture = preview.size,
              let target = CameraTap.sensorPoint(
                  for: point, view: view.bounds.size, picture: picture, fills: preview.fills,
                  rotation: cameraFrames.rotation)
        else { return false }
        return CameraDevice.focus(cameraDevice, at: target)
    }

    /// A view of the track being sent, drawn unmirrored so it shows what leaves the phone. `fills` crops the picture to
    /// cover the view instead of showing it whole. `onPictureSize` gets the size of the picture it draws, turned upright.
    /// Release it with `releaseCameraPreview`.
    public func makeCameraPreview(
        fills: Bool = false, onPictureSize: @escaping @MainActor (CGSize) -> Void
    ) -> UIView {
        let view = RTCMTLVideoView(frame: .zero)
        view.videoContentMode = fills ? .scaleAspectFill : .scaleAspectFit
        view.clipsToBounds = true
        let size = LivePreviewSize(fills: fills, report: onPictureSize)
        view.delegate = size
        previewSizes[ObjectIdentifier(view)] = size
        previews.append(view)
        cameraTrack?.add(view)
        return view
    }

    public func releaseCameraPreview(_ view: UIView) {
        guard let view = view as? RTCMTLVideoView else { return }
        cameraTrack?.remove(view)
        previews.removeAll { $0 === view }
        previewSizes[ObjectIdentifier(view)] = nil
    }

    private func startScreen(_ factory: RTCPeerConnectionFactory, _ sender: RTCRtpSender) {
        guard let screenFeed else { return deliver(.captureFailed(.screen)) }
        let source = screenSource ?? factory.videoSource(forScreenCast: true)
        screenSource = source
        let track = screenTrack ?? factory.videoTrack(with: source, trackId: "live-screen")
        screenTrack = track
        screenFeed.attach(RTCVideoCapturer(delegate: source))
        sender.track = track
    }

    fileprivate struct CameraChoice {
        let device: AVCaptureDevice
        let format: AVCaptureDevice.Format
        let framesPerSecond: Int
    }

    /// The call's camera on the wanted side only, in the supported format nearest 1280x720, at a frame rate that format
    /// allows.
    private static func cameraChoice(position: AVCaptureDevice.Position, framesPerSecond: Int) -> CameraChoice? {
        guard let device = CameraDevice.on(position) else { return nil }
        func area(_ format: AVCaptureDevice.Format) -> Int {
            let size = CMVideoFormatDescriptionGetDimensions(format.formatDescription)
            return Int(size.width) * Int(size.height)
        }
        guard let format = RTCCameraVideoCapturer.supportedFormats(for: device)
            .min(by: { abs(area($0) - 1280 * 720) < abs(area($1) - 1280 * 720) })
        else { return nil }
        let highest = format.videoSupportedFrameRateRanges.map(\.maxFrameRate).max() ?? Double(framesPerSecond)
        return CameraChoice(device: device, format: format, framesPerSecond: max(1, min(framesPerSecond, Int(highest))))
    }

    // MARK: Events

    private func deliver(_ event: LiveNativeEvent) {
        guard !closed, !released else { return }
        // Readiness moves before the session hears of the event, so nothing reads a stale "can be heard".
        switch event {
        case let .connection(state):
            if state == .connected { audioStart.mark(.connected) }
            updateReadiness { $0.connection(up: state == .connected) }
        case .audioRouteChanged where tookAudio: audioStart.route(liveAudioOutput())
        case let .dataMessage(data, isBinary: false): audioStart.providerEvent(data)
        default: break
        }
        onEvent(event)
    }
}

// The library's completion handlers run on its own threads, so they are built outside the main actor.

private func createOffer(_ peer: RTCPeerConnection) async throws -> RTCSessionDescription {
    try await withCheckedThrowingContinuation { continuation in
        peer.offer(for: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)) { description, error in
            if let description {
                continuation.resume(returning: description)
            } else {
                continuation.resume(throwing: error ?? LiveNativeError.noLocalDescription)
            }
        }
    }
}

private func setLocalDescription(_ peer: RTCPeerConnection, _ description: RTCSessionDescription) async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        peer.setLocalDescription(description) { error in
            if let error { continuation.resume(throwing: error) } else { continuation.resume() }
        }
    }
}

private func setRemoteDescription(_ peer: RTCPeerConnection, _ description: RTCSessionDescription) async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        peer.setRemoteDescription(description) { error in
            if let error { continuation.resume(throwing: error) } else { continuation.resume() }
        }
    }
}

private func startCapture(
    _ capturer: RTCCameraVideoCapturer, _ choice: LiveNativeMedia.CameraChoice,
    completion: @escaping @Sendable (_ failed: Bool) -> Void
) {
    capturer.startCapture(with: choice.device, format: choice.format, fps: choice.framesPerSecond) { error in
        completion(error != nil)
    }
}

/// Stands between the camera and the video source: a frame passes only while the chosen zoom is applied (see
/// `CameraZoomGate`), and each one's turn is noted for taps on the preview.
private final class LiveCameraFrames: NSObject, RTCVideoCapturerDelegate, @unchecked Sendable {
    private let source: RTCVideoSource
    /// Asks for the zoom to be applied again; at most one ask is outstanding.
    private let onHeld: @Sendable () -> Void
    private let lock = NSLock()
    private var gate = CameraZoomGate()
    private var device: AVCaptureDevice?
    private var asking = false
    private var turn = 90

    init(source: RTCVideoSource, onHeld: @escaping @Sendable () -> Void) {
        self.source = source
        self.onHeld = onHeld
    }

    var rotation: Int { lock.withLock { turn } }

    /// The camera is starting or changing side: nothing passes, and there is no device to ask about yet.
    func reset() {
        lock.withLock {
            gate.hold()
            device = nil
            asking = false
        }
    }

    func hold() { lock.withLock { gate.hold() } }

    var isHeld: Bool { lock.withLock { gate.isHeld } }

    func apply(_ zoom: Double, to device: AVCaptureDevice, of session: AVCaptureSession) {
        lock.withLock {
            self.device = device
            gate.request(zoom)
        }
        let factor = device.applyZoom(zoom)
        lock.withLock {
            gate.applied(factor: factor, at: CameraDevice.now(of: session))
            asking = false
        }
    }

    func capturer(_ capturer: RTCVideoCapturer, didCapture frame: RTCVideoFrame) {
        let (passes, asks) = lock.withLock { () -> (Bool, Bool) in
            turn = frame.rotation.rawValue
            guard let device else { return (false, false) }
            let passes = gate.admits(factor: device.videoZoomFactor, at: frame.timeStampNs)
            let asks = gate.isHeld && !asking
            if asks { asking = true }
            return (passes, asks)
        }
        if passes { source.capturer(capturer, didCapture: frame) }
        if asks { onHeld() }
    }
}

/// Resumes a continuation once, whichever of the library's answer and the timeout comes first.
private final class LiveStatsOnce: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<[LiveStatsRecord]?, Never>?

    init(_ continuation: CheckedContinuation<[LiveStatsRecord]?, Never>) {
        self.continuation = continuation
    }

    func finish(_ records: [LiveStatsRecord]?) {
        let taken = lock.withLock { () -> CheckedContinuation<[LiveStatsRecord]?, Never>? in
            let current = continuation
            continuation = nil
            return current
        }
        taken?.resume(returning: records)
    }
}

/// The peer connection's statistics reduced to records, or nil when the library has not answered within a second. The
/// reduction happens inside the library's callback, so no library type leaves it.
private func readStatistics(_ peer: RTCPeerConnection) async -> [LiveStatsRecord]? {
    await withCheckedContinuation { continuation in
        let once = LiveStatsOnce(continuation)
        peer.statistics { report in
            once.finish(report.statistics.values.map(statsRecord))
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 1) { once.finish(nil) }
    }
}

private func statsRecord(_ statistics: RTCStatistics) -> LiveStatsRecord {
    var numbers: [String: Double] = [:]
    for (key, value) in statistics.values {
        if let number = value as? NSNumber { numbers[key] = number.doubleValue }
    }
    // Older library builds name the kind `mediaType`.
    let kind = statistics.values["kind"] as? String ?? statistics.values["mediaType"] as? String
    return LiveStatsRecord(type: statistics.type, kind: kind, numbers: numbers)
}

/// The current output as a class. An earpiece anywhere in the route counts, as it does for the loudspeaker rule.
private func liveAudioOutput() -> LiveAudioOutput {
    let ports = AVAudioSession.sharedInstance().currentRoute.outputs.map(\.portType)
    if ports.contains(.builtInReceiver) { return .earpiece }
    guard let port = ports.first else { return .other }
    switch port {
    case .builtInSpeaker: return .loudspeaker
    case .headphones, .lineOut, .usbAudio: return .wired
    case .bluetoothHFP, .bluetoothA2DP, .bluetoothLE: return .bluetooth
    default: return .other
    }
}

/// Keeps and passes on the picture size a preview draws.
private final class LivePreviewSize: NSObject, RTCVideoViewDelegate {
    let fills: Bool
    private(set) var size: CGSize?
    private let report: @MainActor (CGSize) -> Void

    init(fills: Bool, report: @escaping @MainActor (CGSize) -> Void) {
        self.fills = fills
        self.report = report
    }

    /// The library calls this on the main queue.
    func videoView(_ videoView: any RTCVideoRenderer, didChangeVideoSize size: CGSize) {
        self.size = size
        let report = report
        MainActor.assumeIsolated { report(size) }
    }
}

/// The library's interruption reports, followed for the whole process: a call's own observer goes with its media and
/// would miss the end of an interruption that outlived the call. The library also reports an end when the app becomes
/// active or the session activates again, as its own audio device relies on.
@MainActor
private enum LiveSystemAudio {
    static let interruption: LiveAudioInterruption = {
        let interruption = LiveAudioInterruption()
        RTCAudioSession.sharedInstance().add(reports)
        return interruption
    }()
    private static let reports = LiveInterruptionReports()
}

/// The library calls from its own threads; the main queue keeps the order they happened in.
private final class LiveInterruptionReports: NSObject, RTCAudioSessionDelegate {
    func audioSessionDidBeginInterruption(_ session: RTCAudioSession) { report(true) }

    func audioSessionDidEndInterruption(_ session: RTCAudioSession, shouldResumeSession: Bool) { report(false) }

    private func report(_ held: Bool) {
        DispatchQueue.main.async { MainActor.assumeIsolated { LiveSystemAudio.interruption.report(held) } }
    }
}

/// Receives the library's delegate callbacks on its own threads and forwards them. It holds no call state of its own
/// beyond whether the audio unit is running and what the loudspeaker rule has seen of this call's route.
final class LiveNativeBridge: NSObject, RTCPeerConnectionDelegate, RTCDataChannelDelegate, RTCAudioSessionDelegate,
    @unchecked Sendable
{
    private let lock = NSLock()
    private var emitter: (@Sendable (LiveNativeEvent) -> Void)?
    private var audioRunning = false
    private var sessionActivatedAt: ContinuousClock.Instant?
    private var loudspeaker = VoiceLoudspeakerRule()

    var emit: (@Sendable (LiveNativeEvent) -> Void)? {
        get { lock.withLock { emitter } }
        set { lock.withLock { emitter = newValue } }
    }

    var isAudioRunning: Bool { lock.withLock { audioRunning } }

    var activatedAt: ContinuousClock.Instant? { lock.withLock { sessionActivatedAt } }

    private func send(_ event: LiveNativeEvent) { emit?(event) }

    // RTCPeerConnectionDelegate. Only the connection state matters; the rest are required and unused.
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
        switch newState {
        case .new: send(.connection(.new))
        case .connecting: send(.connection(.connecting))
        case .connected: send(.connection(.connected))
        case .disconnected: send(.connection(.disconnected))
        case .failed: send(.connection(.failed))
        case .closed: send(.connection(.closed))
        @unknown default: break
        }
    }

    func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}

    // RTCDataChannelDelegate
    func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        send(.dataChannel(open: dataChannel.readyState == .open))
    }

    func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        send(.dataMessage(buffer.data, isBinary: buffer.isBinary))
    }

    // RTCAudioSessionDelegate, called on a system notification thread or a WebRTC thread (per the header).
    func audioSessionDidBeginInterruption(_ session: RTCAudioSession) {
        lock.withLock { loudspeaker.audioInterrupted() }
    }

    func audioSessionDidEndInterruption(_ session: RTCAudioSession, shouldResumeSession: Bool) {
        if session.isAudioEnabled { preferLoudspeaker() }
    }

    func audioSessionDidChangeRoute(
        _ session: RTCAudioSession, reason: AVAudioSession.RouteChangeReason, previousRoute: AVAudioSessionRouteDescription
    ) {
        // The loudspeaker override ends with any route change, so unplugging headphones lands on the earpiece again.
        lock.withLock { loudspeaker.routeChanged(reason, on: .sharedInstance()) }
        if session.isAudioEnabled { preferLoudspeaker() }
        send(.audioRouteChanged(reason))
    }

    func audioSessionMediaServerTerminated(_ session: RTCAudioSession) { send(.audioMediaServicesLost) }
    func audioSessionMediaServerReset(_ session: RTCAudioSession) { send(.audioMediaServicesReset) }

    /// WebRTC has just activated its voice-chat session and has not started the audio unit yet.
    @objc(audioSession:didSetActive:)
    func audioSession(_ session: RTCAudioSession, didSetActive active: Bool) {
        guard active else { return }
        lock.withLock { if sessionActivatedAt == nil { sessionActivatedAt = .now } }
        preferLoudspeaker()
    }

    /// Voice chat puts a bare iPhone on the earpiece. Live has no speaker button, so it plays on the loudspeaker there,
    /// as Realtime does.
    private func preferLoudspeaker() {
        try? lock.withLock { loudspeaker }.apply(to: .sharedInstance())
    }

    /// The statistics showed the call's audio running: the output is checked once more, and from here an earpiece Dan
    /// picks is his choice.
    func audioUnitProvenRunning() {
        preferLoudspeaker()
        lock.withLock { loudspeaker.audioStarted() }
    }

    func audioSessionDidStartPlayOrRecord(_ session: RTCAudioSession) { lock.withLock { audioRunning = true } }
    func audioSessionDidStopPlayOrRecord(_ session: RTCAudioSession) { lock.withLock { audioRunning = false } }
}

extension LivePeerSession {
    /// The proposed mapping from the adapter's events to the session. Untested on a device.
    /// - Audio interruptions are not events here: the session follows them on each media (`followAudioInterruption`).
    /// - Losing or resetting the media services, a failed peer connection or a closed one ends the call as reconnectable.
    /// - A source that could not start is stopped, so the broker is told the share ended.
    /// - A text message on the data channel is the provider's own event; the session takes its transcript text.
    /// - Route changes need no session call. `disconnected` can recover, so it waits.
    public func handleNative(_ event: LiveNativeEvent) {
        switch event {
        case .audioMediaServicesLost, .audioMediaServicesReset, .connection(.failed), .connection(.closed): transportLost()
        case let .captureFailed(source): stopShare(source)
        case let .dataMessage(data, isBinary: false): receiveProviderEvent(data)
        case .audioRouteChanged, .connection, .dataChannel, .dataMessage: break
        }
    }
}
#endif
