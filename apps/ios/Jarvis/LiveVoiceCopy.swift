import JarvisCore
import LivePeerPrototype

/// The words Voice uses for a Live call that is not running or whose camera or screen is not on. Short, in Dan's terms,
/// and never a call's text, a frame or a log line: the camera's counts are numbers and the track's state only.
enum LiveVoiceCopy {
    static let inChat = "Your unsent words are in Chat."
    static let ambiguous = "A reply may exist. Check the conversation in Chat."
    static let checkUsage = "Check Live usage"
    static let screenSheet = "Start the broadcast in the sheet iOS shows."
    /// The one source a call can have is declared with the offer, so it is chosen before the call and not during it.
    static let sourceAtStart = "Camera and screen are chosen before the call starts"

    static func name(_ source: LiveShareSource) -> String { source == .camera ? "Camera" : "Screen" }

    static func withdrawn(_ source: LiveShareSource) -> String {
        "The host withdrew the \(name(source).lowercased()). End the call and start again to share it."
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
        case .noVideo: "This call has no video."
        case .refused: "Live did not accept the \(name(source).lowercased())."
        case .captureFailed: source == .camera ? "The camera is unavailable." : "The screen could not be captured."
        case .endedByHost: "Live stopped the \(name(source).lowercased()). The call goes on."
        case .permissionDenied: "Jarvis cannot use the camera. Turn it on in iPhone Settings."
        case .unavailable: source == .camera ? "The camera is not available." : "Screen sharing is not available in this build."
        case .broadcastEnded: "The screen recording stopped."
        case .broadcastBusy: "Another screen recording is running. Stop it, then try again."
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
        case .dropped: "The connection dropped. Start again to continue."
        case .ended: "The call ended."
        }
    }
}
