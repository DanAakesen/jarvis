import Foundation

public enum ScreenShareState: Equatable, Sendable {
    case idle
    case starting
    case live
    case stopped
    case extensionMissing
    case failed
}

/// Tracks one screen-sharing attempt. The system broadcast picker reports nothing back to the app, so the
/// broadcast extension's heartbeat (`isSharing`) is the only signal that a broadcast actually began.
public struct ScreenShareSession: Equatable, Sendable {
    public static let startTimeout: TimeInterval = 20

    public private(set) var state: ScreenShareState = .idle
    /// The unique lifetime of the live broadcast, minted by the broadcast extension when it starts and read back from
    /// its heartbeat. It is the same on every screen that observes that broadcast, so a screen rebuilt while the share
    /// lives keeps it, and any other or later share has another one. Nil while no share is live or when the heartbeat
    /// carried none.
    public private(set) var shareID: String?
    private var startedAt: Date?
    private var awaitingBroadcastEnd = false

    public init() {}

    public var isBusy: Bool { state == .starting || state == .live }

    private mutating func goLive(shareID: String?) {
        state = .live
        self.shareID = shareID
    }

    /// Returns true when the system broadcast picker should be presented now.
    public mutating func requestStart(extensionInstalled: Bool, now: Date = Date()) -> Bool {
        guard !isBusy else { return false }
        guard extensionInstalled else {
            state = .extensionMissing
            startedAt = nil
            return false
        }
        state = .starting
        startedAt = now
        awaitingBroadcastEnd = false
        return true
    }

    public mutating func requestStop() {
        guard isBusy else { return }
        state = .stopped
        shareID = nil
        startedAt = nil
        awaitingBroadcastEnd = true
    }

    /// Something else stopped this broadcast (a call that watched it). Its late heartbeat must not revive it here.
    public mutating func adoptStop(of stoppedShareID: String?) {
        guard let stoppedShareID, shareID == stoppedShareID else { return }
        requestStop()
    }

    /// `shareID` is the broadcast's own id read in the same heartbeat as `isSharing`. A live share that now reports a
    /// different id is a new broadcast that began between two observations, so it is a new share; an unreadable id never
    /// replaces the one already known.
    public mutating func observe(isSharing: Bool, shareID: String? = nil, now: Date = Date()) {
        if awaitingBroadcastEnd {
            if !isSharing { awaitingBroadcastEnd = false }
            return
        }
        switch state {
        case .starting:
            if isSharing {
                goLive(shareID: shareID)
                startedAt = nil
            } else if let startedAt, now.timeIntervalSince(startedAt) > Self.startTimeout {
                state = .failed
                self.startedAt = nil
            }
        case .live:
            if !isSharing {
                state = .stopped
                self.shareID = nil
            } else if let shareID, shareID != self.shareID {
                self.shareID = shareID
            }
        case .idle, .stopped, .failed, .extensionMissing:
            if isSharing { goLive(shareID: shareID) }
        }
    }
}
