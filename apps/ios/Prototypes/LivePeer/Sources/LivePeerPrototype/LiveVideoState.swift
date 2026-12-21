import Foundation

/// Why a video source is not running, in terms the page can word. The session says only that a share was refused or
/// released; this keeps what Dan has to be told apart from a share he ended himself.
public enum LiveVideoProblem: Equatable, Sendable {
    /// The host does not allow this source on this call.
    case notAllowed
    /// The call was started without video. Video is decided when the call is offered and needs a new call.
    case noVideo
    /// The host refused for a reason this app does not name.
    case refused
    /// The source could not start or stopped by itself.
    case captureFailed
    /// The host ended the share and the call went on.
    case endedByHost
    /// The phone's camera permission is off.
    case permissionDenied
    /// The screen broadcast cannot be offered on this build.
    case unavailable
    /// The system broadcast stopped while the share was on.
    case broadcastEnded
    /// Another screen recording (Chat, Voice or Control Center) is running. It is never taken over or ended from Live.
    case broadcastBusy
}

/// What the camera and the screen are doing, as Dan sees it. One source runs at a time. The state is moved only by what
/// Dan did and by what the session reported, so a capture that ends for any other reason is shown and never silent.
public struct LiveVideoState: Equatable, Sendable {
    public enum Status: Equatable, Sendable {
        case off
        /// The phone is getting ready: asking for permission, or waiting for the system broadcast. Dan can cancel, and
        /// nothing here ends by itself.
        case preparing
        /// The host was asked and has not answered. The camera stays here after the host approved it until video bytes are
        /// seen leaving the phone, so it is never shown as on on the host's word alone.
        case starting
        case on
        /// The camera was approved and has run for a while, and the picture is not leaving the phone. Capture is still
        /// running, so Dan can stop it, and it is on again if the picture starts to flow.
        case noPicture(LiveVideoFault)
        case problem(LiveVideoProblem)

        /// Capture is running or about to run, so Dan can stop it.
        public var isBusy: Bool {
            switch self {
            case .preparing, .starting, .on, .noPicture: true
            case .off, .problem: false
            }
        }
    }

    public private(set) var camera = Status.off
    public private(set) var screen = Status.off

    public init() {}

    public func status(_ source: LiveShareSource) -> Status {
        source == .camera ? camera : screen
    }

    /// The source that is preparing, starting or on.
    public var busySource: LiveShareSource? {
        if camera.isBusy { return .camera }
        if screen.isBusy { return .screen }
        return nil
    }

    private mutating func set(_ source: LiveShareSource, _ status: Status) {
        switch source {
        case .camera: camera = status
        case .screen: screen = status
        }
    }

    private static func other(_ source: LiveShareSource) -> LiveShareSource {
        source == .camera ? .screen : .camera
    }

    /// Dan asked for a source. The other one is no longer wanted, so it is off from now on: ending it is the caller's
    /// part, and its release is then not a problem.
    public mutating func requested(_ source: LiveShareSource) {
        set(Self.other(source), .off)
        set(source, .preparing)
    }

    /// The phone is ready and the host has been asked.
    public mutating func asked(_ source: LiveShareSource) {
        if status(source) == .preparing { set(source, .starting) }
    }

    /// Dan stopped it, or cancelled before it began.
    public mutating func stopped(_ source: LiveShareSource) {
        set(source, .off)
    }

    /// The phone could not get ready (permission off, no broadcast on this build). Only a source Dan asked for.
    public mutating func blocked(_ source: LiveShareSource, _ problem: LiveVideoProblem) {
        if status(source).isBusy { set(source, .problem(problem)) }
    }

    /// The native capture said the source could not start or stopped by itself. The session's release follows it.
    public mutating func captureFailed(_ source: LiveShareSource) {
        blocked(source, .captureFailed)
    }

    /// The source the session is sending now, read after its events. A screen the host approved is on. An approved camera is
    /// on only when `flow(_:)` has seen its picture leave the phone. A share that was on and is no longer sent without any
    /// event told here ended without a word, and is shown as ended by the host.
    public mutating func sending(_ active: LiveShareSource?) {
        for source in [LiveShareSource.camera, .screen] {
            switch (status(source), active == source) {
            case (.starting, true), (.preparing, true):
                set(source, source == .screen ? .on : .starting)
            case (.on, false), (.noPicture, false): set(source, .problem(.endedByHost))
            default: break
            }
        }
    }

    /// What the camera's statistics say, read only while the session is sending the camera. `flowing` turns an approved
    /// camera on; a fault shows the first stage that stopped, and a later `flowing` clears it.
    public mutating func flow(_ verdict: LiveVideoFlow) {
        switch (camera, verdict) {
        case (.starting, .flowing), (.noPicture, .flowing): camera = .on
        case let (.starting, .fault(fault)), let (.on, .fault(fault)), let (.noPicture, .fault(fault)):
            camera = .noPicture(fault)
        default: break
        }
    }

    public mutating func apply(_ event: LivePeerEvent) {
        switch event {
        case let .shareRefused(source, code):
            guard status(source).isBusy else { return }
            switch code {
            case .videoNotPermitted: set(source, .problem(.notAllowed))
            case .videoNotNegotiated: set(source, .problem(.noVideo))
            default: set(source, .problem(.refused))
            }
        case let .releaseShare(source):
            // A release of a share that was running or asked for, with nothing from Dan, came from the host.
            switch status(source) {
            case .on, .starting, .noPicture: set(source, .problem(.endedByHost))
            default: break
            }
        case .fellBack, .ended:
            callEnded()
        default:
            break
        }
    }

    /// The call is over, so every source is off and nothing from it is kept.
    public mutating func callEnded() {
        camera = .off
        screen = .off
    }
}
