import Foundation

/// Tracks iOS audio session interruptions (phone calls, Siri, navigation prompts) across iPhone Voice and CarPlay.
/// Keeps the active call in a non-listening state while interrupted, ends cleanly if the interruption never clears,
/// and prevents a late `.ended` notification from restarting audio after the owner ended the call.
public struct VoiceAudioInterruptionStateMachine: Equatable, Sendable {
    /// Bounded wait before ending a call whose audio interruption never delivers `.ended`.
    public static let timeoutSeconds: Int = 60

    public enum Phase: Equatable, Sendable {
        case inactive
        case active
        case interrupted
    }

    public enum Event: Equatable, Sendable {
        case sessionStarted
        case sessionEnded
        case interruptionBegan
        case interruptionEnded(shouldResume: Bool)
        case interruptionTimedOut
    }

    public enum Action: Equatable, Sendable {
        case none
        case pauseAndStartTimeout
        case resume(reactivateSession: Bool)
        case endCall
    }

    public private(set) var phase: Phase = .inactive

    public init() {}

    public var isInterrupted: Bool { phase == .interrupted }

    @discardableResult
    public mutating func apply(_ event: Event) -> Action {
        switch event {
        case .sessionStarted:
            phase = .active
            return .none
        case .sessionEnded:
            phase = .inactive
            return .none
        case .interruptionBegan:
            guard phase == .active else { return .none }
            phase = .interrupted
            return .pauseAndStartTimeout
        case .interruptionEnded(let shouldResume):
            guard phase == .interrupted else { return .none }
            phase = .active
            return .resume(reactivateSession: shouldResume)
        case .interruptionTimedOut:
            guard phase == .interrupted else { return .none }
            phase = .inactive
            return .endCall
        }
    }
}
