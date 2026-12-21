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
    /// The route for a settings answer. A server that does not know the per-device model (a legacy read) leaves the
    /// choice to this device's own preference; a server that does know it is the only authority.
    public static func route(
        for settings: JarvisVoiceSettings, legacyChoice: () -> VoiceModelChoice
    ) -> VoiceStartRoute {
        guard settings.choosesVoiceModel, let model = settings.voiceModel else {
            return legacyChoice() == .live ? .live : .realtime
        }
        switch model {
        case .realtime: return .realtime
        case .live: return settings.liveIsAvailable ? .live : .refused(.liveUnavailable)
        }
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
    public func resolve(
        read: () async throws -> JarvisVoiceSettings,
        legacyChoice: () -> VoiceModelChoice = { VoiceModelPreference.load() }
    ) async -> VoiceStartRoute? {
        guard !isResolving else { return nil }
        isResolving = true
        ticket += 1
        let mine = ticket
        let route: VoiceStartRoute
        do {
            route = VoiceStartRouting.route(for: try await read(), legacyChoice: legacyChoice)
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
