import Foundation

/// What the player does when the relay or the provider cancels a response.
///
/// The relay sends audio faster than it plays, so `response.done` usually arrives while seconds of the answer are
/// still queued, and the screen no longer has an active response by then. A cancel names one response and takes
/// only that response's queued audio out, whether or not it is the active one: another reply that is still queued
/// keeps playing, and a fresh interruption cancels each queued reply by its own id.
public struct VoiceCancelledPlayback: Equatable, Sendable {
    /// The only response whose queued audio goes.
    public let retiredResponseIDs: Set<String>
    /// Whether the cancelled response was the one being generated, so the screen has no active response any more.
    public let clearsActiveResponse: Bool

    public static func plan(cancelled responseID: String, active activeResponseID: String?) -> VoiceCancelledPlayback {
        VoiceCancelledPlayback(retiredResponseIDs: [responseID], clearsActiveResponse: activeResponseID == responseID)
    }
}

/// What the audio engine still owes the voice session: one receipt per response, once its audio has stopped.
///
/// The engine owns the player and its buffers; this owns the counting, so the rule is testable without audio.
/// A response is over when the backend has finished it and its last buffer has played, or when the player is
/// stopped under it. A response that is never reported keeps the session on Speaking.
public struct VoicePlaybackLedger: Sendable {
    public struct Receipt: Equatable, Sendable {
        public let responseID: String
        /// Whether any of the response's audio reached the player.
        public let audible: Bool
    }

    private struct Progress {
        var lastBuffer = 0
        var finished = false
    }

    private var responses: [String: Progress] = [:]
    private var lastScheduled = 0
    private var playedThrough = 0
    private var audibleBuffers = Set<Int>()
    /// Queued buffers not yet played, by sequence. Retiring a response leaves gaps in the sequence.
    private var queued: [Int: String] = [:]

    /// The next buffer at the speaker, independently of whether the relay has finished the response.
    public var isPlayingSpeech: Bool {
        guard let next = queued.keys.min() else { return false }
        return audibleBuffers.contains(next)
    }

    public init() {}

    /// One more buffer of this response is queued on the player.
    @discardableResult
    public mutating func bufferScheduled(responseID: String, containsSpeech: Bool = true) -> Int {
        lastScheduled += 1
        if containsSpeech { audibleBuffers.insert(lastScheduled) }
        responses[responseID, default: Progress()].lastBuffer = lastScheduled
        queued[lastScheduled] = responseID
        return lastScheduled
    }

    /// A queued buffer of this response has played.
    public mutating func bufferPlayed(_ sequence: Int) -> [Receipt] {
        // Buffers play in schedule order on this player. A later callback also confirms earlier buffers.
        guard sequence > playedThrough, sequence <= lastScheduled else { return [] }
        for index in (playedThrough + 1)...sequence {
            audibleBuffers.remove(index)
            queued.removeValue(forKey: index)
        }
        playedThrough = sequence
        let finished = responses.filter { $0.value.finished && $0.value.lastBuffer <= playedThrough }
        return finished.sorted { $0.value.lastBuffer < $1.value.lastBuffer }.map { id, _ in
            responses.removeValue(forKey: id)
            return Receipt(responseID: id, audible: true)
        }
    }

    /// The backend has sent all the audio of this response.
    public mutating func responseFinished(responseID: String) -> Receipt? {
        var progress = responses[responseID, default: Progress()]
        progress.finished = true
        if progress.lastBuffer <= playedThrough {
            responses.removeValue(forKey: responseID)
            return Receipt(responseID: responseID, audible: progress.lastBuffer != 0)
        }
        responses[responseID] = progress
        return nil
    }

    /// The player was stopped, so nothing queued will play: every response it held is over.
    public mutating func playbackStopped() -> [Receipt] {
        let receipts = responses
            .map { Receipt(responseID: $0.key, audible: $0.value.lastBuffer != 0) }
            .sorted { $0.responseID < $1.responseID }
        responses.removeAll()
        audibleBuffers.removeAll()
        queued.removeAll()
        playedThrough = lastScheduled
        return receipts
    }

    /// What removing some responses from the queue leaves behind.
    public struct Retirement: Equatable, Sendable {
        /// Responses that were retired, reported as over like a stopped player does.
        public let receipts: [Receipt]
        /// Buffers of other responses that must keep playing, in play order.
        public let keptSequences: [Int]
        /// Whether any queued buffer was removed, so the player has to be rebuilt.
        public let removedAudio: Bool
    }

    /// Takes only these responses out of the queue; every other response keeps its place. A response with
    /// nothing queued or unfinished (already played out, or never heard) is left alone.
    public mutating func retire(responseIDs: Set<String>) -> Retirement {
        let retired = responses.keys.filter { responseIDs.contains($0) }
        let removed = queued.filter { responseIDs.contains($0.value) }.map(\.key)
        let receipts = retired
            .sorted()
            .map { Receipt(responseID: $0, audible: responses[$0]?.lastBuffer != 0) }
        for id in retired { responses.removeValue(forKey: id) }
        for sequence in removed {
            queued.removeValue(forKey: sequence)
            audibleBuffers.remove(sequence)
        }
        if queued.isEmpty { playedThrough = lastScheduled }
        return Retirement(receipts: receipts, keptSequences: queued.keys.sorted(), removedAudio: !removed.isEmpty)
    }
}
