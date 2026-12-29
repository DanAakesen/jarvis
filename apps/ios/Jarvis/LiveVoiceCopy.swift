import JarvisCore
import LivePeerPrototype

/// The words Voice uses for a Live call that is not running or whose camera or screen is not on. Short, in Dan's terms,
/// and never a call's text, a frame or a log line: the camera's counts are numbers and the track's state only.
enum LiveVoiceCopy {
    static let inChat = "Your unsent words are in Chat."
    /// A press without a confirmed outcome is never called unsent: the host may have it.
    static let unconfirmedInChat = "A message from this call may not have arrived. Check Chat before sending it again."
    static let ambiguous = "A reply may exist. Check the conversation in Chat."
    static let checkUsage = "Check Live usage"
    static let dismissUsageCheck = "Dismiss"
    static let screenSheet = "Start the broadcast in the sheet iOS shows."
    /// A call whose offer had no video section never gains one: the host decides it when it answers the offer.
    static let noVideo = "This call has no video. Start a new call to share the camera or screen."
    static let cameraStarting = "Starting the camera. Live cannot see it yet."
    static let restartCamera = "Restart camera"
    static let stopVideo = "Stop video"
    static let shareVideo = "Share video"
    static let tryAgain = "Try again"
    static let showPreview = "Show preview"
    static let hidePreview = "Hide preview"

    static func name(_ source: LiveShareSource) -> String { source == .camera ? "Camera" : "Screen" }

    static func withdrawn(_ source: LiveShareSource) -> String {
        "Live withdrew the \(name(source).lowercased()) for this call. Start a new call to share it again."
    }

    // Only the camera is checked: a screen that is not changing sends no frames, and that is not a fault.
    static func noPicture(_ fault: LiveVideoFault) -> String {
        switch fault {
        case .notAccepted: "Live did not take the camera's video in the call. Live cannot see anything."
        case .noTrack: "The camera is not attached to the call. Live cannot see anything."
        case .trackOff: "The camera's video is switched off in the call. Live cannot see anything."
        case .noCapture: "The camera is not giving a picture. Live cannot see anything."
        case .notEncoded: "The picture is not being prepared to send. Live cannot see anything."
        case .notSent: "The picture is not leaving this iPhone. Live cannot see anything."
        }
    }

    // Counts and the track's state only, with a dash for a number the library did not give. No frame and no call text.
    static func cameraFacts(_ sample: LiveVideoFlowSample) -> String {
        func count(_ value: Int?) -> String { value.map { $0.formatted() } ?? "-" }
        func bytes(_ value: Int?) -> String {
            value.map { Int64($0).formatted(.byteCount(style: .file)) } ?? "-"
        }
        var parts = [
            "Captured \(count(sample.captured))", "encoded \(count(sample.encoded))", "sent \(bytes(sample.sentBytes))",
        ]
        switch sample.track {
        case .detached: parts.append("no track")
        case .disabled: parts.append("track off")
        case .ended: parts.append("track ended")
        case .live, nil: break
        }
        return parts.joined(separator: " · ")
    }

    static func problem(_ problem: LiveVideoProblem, _ source: LiveShareSource) -> String {
        switch problem {
        case .notAllowed: "Live does not allow the \(name(source).lowercased()) on this call."
        case .noVideo: noVideo
        case .refused: "Live did not accept the \(name(source).lowercased())."
        case .captureFailed: source == .camera ? "The camera is unavailable." : "The screen could not be captured."
        case .endedByHost: "Live stopped the \(name(source).lowercased()). The call goes on."
        case .permissionDenied: "Jarvis cannot use the camera. Turn it on in iPhone Settings."
        case .unavailable: source == .camera ? "The camera is not available." : "Screen sharing is not available in this build."
        case .broadcastEnded: "The screen recording stopped."
        case .broadcastBusy: "Another screen recording is running. Stop it, then try again."
        case .leftApp: "The \(name(source).lowercased()) stopped when you left Jarvis. The call goes on."
        case .phoneLocked: "Screen sharing stopped when the iPhone locked. The call goes on."
        }
    }

    /// Never promises another voice: Live never falls back to Realtime by itself, so what Dan can do is named.
    static func message(_ failure: LiveVoiceFailure) -> String {
        switch failure {
        case .signInRequired: "Sign in again to use Live."
        case .microphoneOff: "Microphone access is off. Turn it on in iPhone Settings."
        case .voiceRunning: "A Realtime call is still running. End it first."
        case .unavailable, .notAvailable: "Live is not available right now. Try again, or choose Realtime 2.1 in Settings."
        case .couldNotStart: "Live could not start on this iPhone. Try again, or choose Realtime 2.1 in Settings."
        case .couldNotReach: "Could not reach Live. Check the connection and try again."
        case .stopped: "Live was stopped. Start it again to continue."
        case .replaced: "A newer Live call took this call's place. Start again to continue."
        case .dropped: "The connection dropped. Start again to continue."
        case .notRejoined: "Live could not rejoin your earlier call. Start again to go on."
        case .cannotRejoin: "Live could not rejoin your earlier call. To start a new one, which takes over from any other device, press End first."
        case .callActive: "A Live call is still open, maybe on another device, so nothing was started. Try again shortly."
        case .callUnknown: "Live could not check for another call, so nothing was started. Try again shortly."
        case .ended: "The call ended."
        case .briefingStale: "That Home message changed, so no call started."
        case .briefingUnavailable: "That Home message is not available, so no call started."
        }
    }

    /// The action under a refused Home message, and under a start that was refused with one staged: Start voice again
    /// would open a plain call, and the label says so.
    static let startWithoutMessage = "Start without the message"

    static let dismissNotice = "Dismiss"

    /// The call is open and listening, and what Dan asked first did not get the Home message the call was opened for,
    /// because it changed or went. Which of the two it was matters: a question that was not sent can simply be asked
    /// again, one that was sent got no answer. The next ask runs without the message, and only a new call from Home gets
    /// a current one. A message that was taken has nothing to say.
    static func briefingNotice(_ notice: LiveBriefingNotice) -> String? {
        switch notice {
        case .notSent(.bound), .interrupted(.bound): nil
        case .notSent(.stale): "Your question was not sent: that Home message changed. Start a new call from Home for the current one."
        case .notSent(.unavailable): "Your question was not sent: that Home message is not available. Start a new call from Home."
        case .interrupted(.stale):
            "Your question was sent, but that Home message changed, so it was not answered. Ask again without it, or start a new call from Home."
        case .interrupted(.unavailable):
            "Your question was sent, but that Home message is not available, so it was not answered. Ask again without it, or start a new call from Home."
        }
    }
}
