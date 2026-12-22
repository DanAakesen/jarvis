import Foundation

/// Where the ordinary Voice button sends a call, decided by this device's setting on the server at that moment.
public enum VoiceStartRoute: Equatable, Sendable {
    /// The existing Realtime 2.1 call (`/voice`).
    case realtime
    /// The Live 1.2 call (`/voice/live?scope=iphone`).
    case live
    /// No call starts. Dan sees why and chooses what to do; nothing falls back to the other voice.
    case refused(VoiceStartRefusal)
}

public enum VoiceStartRefusal: Equatable, Sendable {
    /// The device is set to Live 1.2 and the server says it cannot start one now.
    case liveUnavailable
    /// The setting could not be read, so no call is started on a guess.
    case settingsUnreadable
}

public enum VoiceStartRouting {
    /// The route for a settings answer. The server is the only authority: a server that knows the per-device model
    /// decides, and a server that does not (a legacy read) has only Realtime 2.1 to start. Nothing stored on this
    /// device chooses or overrides it, and a Live press never becomes Realtime by itself, because Live is only ever
    /// started when the server's own answer says Live. An answer that claims to be version 3 but lacks or garbles the
    /// model never gets here: the read refuses it (`JarvisOwnerControlsClient.voiceSettings`), so it starts nothing.
    public static func route(for settings: JarvisVoiceSettings) -> VoiceStartRoute {
        guard settings.choosesVoiceModel, let model = settings.voiceModel else { return .realtime }
        switch model {
        case .realtime: return .realtime
        case .live: return settings.liveIsAvailable ? .live : .refused(.liveUnavailable)
        }
    }
}

/// What a retry that Dan asked for does about a Voice failure. Coming back to the app (from Settings, an unlock, Control
/// Center or another app) is never such a request: it only refreshes what is shown, so a paid call starts only from
/// Dan's own tap. A call that never opened because the microphone was off is a new call once the microphone is on, so
/// the server's setting decides it again and Dan gets the model he chose, Live included. Only a Realtime call that is
/// being brought back is the same call, and it starts without a read. Nothing starts behind a start that is still
/// being read, after End, or for a failure that is not about the microphone and is Live's (a paid call is only ever
/// started by Dan's own Start voice again).
public enum VoiceRecovery: Equatable, Sendable {
    case none
    /// Retry after a start that needed the microphone: read the setting and route the call, as Start voice does.
    case startSavedModel
    /// The same Realtime call (CarPlay's, or a failed Realtime start) is started again; no read, never Live.
    case restartRealtime

    public struct Situation: Equatable, Sendable {
        /// The Voice screen is showing a failure. An ended or idle screen has nothing to recover.
        public var showsFailure: Bool
        public var microphoneDenied: Bool
        public var callIsLive: Bool
        /// The failure is a start that was refused after the setting was read: it says why and waits for Dan.
        public var startRefused: Bool
        /// The connection was lost: Retry now brings the same call back, not a start.
        public var connectionLost: Bool
        public var startedFromCarPlay: Bool
        /// Dan ended the call, or the start, after the failure. Only a start of his own begins a call from then on.
        public var wasEnded: Bool
        /// The setting is being read for a start that has not begun yet.
        public var isResolving: Bool
        /// A call is starting, ending, or waiting for Chat to take over.
        public var isBusy: Bool
        /// Dan tapped Retry. False for everything the system does on its own, which starts nothing.
        public var requestedByDan: Bool

        public init(
            showsFailure: Bool, microphoneDenied: Bool = false, callIsLive: Bool = false, startRefused: Bool = false,
            connectionLost: Bool = false, startedFromCarPlay: Bool = false, wasEnded: Bool = false,
            isResolving: Bool = false, isBusy: Bool = false, requestedByDan: Bool = false
        ) {
            self.showsFailure = showsFailure
            self.microphoneDenied = microphoneDenied
            self.callIsLive = callIsLive
            self.startRefused = startRefused
            self.connectionLost = connectionLost
            self.startedFromCarPlay = startedFromCarPlay
            self.wasEnded = wasEnded
            self.isResolving = isResolving
            self.isBusy = isBusy
            self.requestedByDan = requestedByDan
        }
    }

    public static func decide(_ situation: Situation) -> VoiceRecovery {
        guard situation.requestedByDan, situation.showsFailure, !situation.wasEnded, !situation.connectionLost,
              !situation.isResolving, !situation.isBusy else { return .none }
        if situation.microphoneDenied {
            // CarPlay has no Live call: its start is always Realtime, with no read.
            return situation.startedFromCarPlay ? .restartRealtime : .startSavedModel
        }
        return situation.callIsLive || situation.startRefused ? .none : .restartRealtime
    }
}

/// What the Voice screen offers under a failure. Whatever the failure, only this tap starts a call: coming back from
/// Settings only changes which action is shown. While the system still says the microphone is off the action is
/// Open Settings; once it is on (or has not been asked yet) the action is Start voice again, which reads the saved
/// model as a new start does. A signed-out failure offers none.
public enum VoiceFailureAction: Equatable, Sendable {
    case openSettings
    case startAgain
    case none

    /// `microphoneAccessOff` is the system's answer, read without asking.
    public static func decide(
        microphoneFailed: Bool, microphoneAccessOff: Bool, signInRequired: Bool
    ) -> VoiceFailureAction {
        if microphoneFailed { return microphoneAccessOff ? .openSettings : .startAgain }
        return signInRequired ? .none : .startAgain
    }
}

/// Dan's End on a Realtime call.
public enum VoiceCallEnd {
    /// Ends the call that is held. With none there is nothing to tear down and nothing that can fail, so End only
    /// leaves: the screen rests after a sign-in, a start failed, or an earlier End or teardown released the call.
    /// Only a held call that cannot be ended cleanly throws.
    public static func end(_ client: VoiceSessionClient?) async throws {
        try await client?.end()
    }
}

/// The one start the Voice screen makes by itself: for Dan's own opening of Voice (the Voice button, a Voice link, Home),
/// the first time the screen is uncovered. It waits while the gate or the privacy cover is up (the lock screen, the Face
/// ID prompt, Control Center) and is spent by the start, so leaving and coming back never makes a second one.
///
/// It lives with the Voice model, not with the screen, because the screen is built again for every new session: a
/// screen that exists only because Dan signed in again is not an opening of his. A session change (expiry, sign-out,
/// sign-in) takes the pending start away and holds the screen at rest, offering Start voice, until Dan taps it. Nothing
/// that follows (the cover lifting after Face ID, an unlock, another screen being built) starts a call.
public struct VoiceAutomaticStart: Equatable, Sendable {
    /// One start is owed to Dan's opening, once the screen is uncovered.
    public private(set) var isPending = true
    /// A session change took the start from a screen that was open: it rests until Dan's own tap.
    public private(set) var isHeld = false

    public init() {}

    /// Dan opened Voice from another page: one start is owed again, and nothing is held.
    public mutating func opened() {
        isPending = true
        isHeld = false
    }

    /// The signed-in session changed. The screen that is open stays as it is and starts nothing by itself.
    public mutating func sessionChanged() {
        isPending = false
        isHeld = true
    }

    /// A call is starting, whoever asked (Dan's tap, CarPlay): nothing is held any more.
    public mutating func started() {
        isHeld = false
    }

    /// True once, when the screen is uncovered.
    public mutating func claim(isCovered: Bool) -> Bool {
        guard isPending, !isCovered else { return false }
        isPending = false
        return true
    }
}

/// One Voice start at a time. The tap claims the gate, the server's setting is read while it is held, and the answer
/// only counts if it is still the one Dan is waiting for: a second tap, or an answer that arrives after End, starts
/// nothing, so a tap opens the microphone and the call once.
@MainActor
public final class VoiceStartResolver {
    public private(set) var isResolving = false
    private var ticket = 0

    public init() {}

    /// The route for this tap, or nil when there is nothing to start: another tap is already resolving, the start was
    /// cancelled, or the answer came too late. `read` is the fresh read of this device's voice settings.
    public func resolve(read: () async throws -> JarvisVoiceSettings) async -> VoiceStartRoute? {
        guard !isResolving else { return nil }
        isResolving = true
        ticket += 1
        let mine = ticket
        let route: VoiceStartRoute
        do {
            route = VoiceStartRouting.route(for: try await read())
        } catch is CancellationError {
            release(mine)
            return nil
        } catch {
            route = .refused(.settingsUnreadable)
        }
        guard release(mine) else { return nil }
        return route
    }

    /// End, or anything that makes the pending start stale, drops its answer. True when one was pending.
    @discardableResult
    public func cancel() -> Bool {
        let wasResolving = isResolving
        isResolving = false
        ticket += 1
        return wasResolving
    }

    @discardableResult
    private func release(_ mine: Int) -> Bool {
        guard isResolving, ticket == mine else { return false }
        isResolving = false
        return true
    }
}
