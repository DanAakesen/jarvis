import Foundation
import JarvisCore

// One Live call over the authenticated entry, composed: the entry client is the session's broker AND its typed channel,
// and this joins the three things the wire does not say for itself. None of it is a decision about the call.
//
//  1. Typed frames have no binding on the wire. The client stamps each with the call the last `ready` named; this hands the
//     frame to the session under the session's own binding, but only when the two agree on conversation, grant AND epoch.
//     The host does not hold typed frames for the answer (it holds only the broker's), so one can arrive while the session
//     is still applying the answer (it is `.connecting`, and drops typed frames). Every one is kept for exactly that call
//     and delivered when it is live, in order, none discarded for a count (a call that is answered late must not lose the
//     frame that settles a press), and never for another call: a newer call, an end or a fall back drops them.
//     A receipt that arrives while a same-socket re-offer is still in flight, or after its `ready`, is not for the call
//     that is being answered: the press it names was made in an earlier call, which the session already ended, so it
//     stays unresolved under its own id and conversation until the owner's History proves it. Nothing is sent again.
//  2. The host's own end (`jarvis.live.ended`) is not a broker frame. It is handed to the session as the end it is, under
//     the grant and epoch of the call it names, so the session's own guards and its own handoff rules decide.
//  3. A socket that closed with no word from the host is `transportLost()` after `typedPathLost`. The host ends the call
//     when its socket closes (L2) and keeps the conversation, so nothing reopens here: Dan's own `start()` opens a new
//     socket and returns to that conversation, with a new grant.
//
// Nothing here touches capture. The microphone is enabled by the session when a call is live and nothing holds it, and a
// socket is only opened by a `start()` Dan made.

@MainActor
public final class LiveEntryCall {
    public let client: LiveEntryClient
    public private(set) var session: LivePeerSession!

    private var buffered: [(stamp: LiveEntryStamp, message: VoiceServerMessage)] = []
    private var lostWhileConnecting: LiveEntryStamp?

    public init(
        baseURL: URL,
        token: @escaping LiveEntryClient.TokenProvider,
        transport: @escaping LiveEntryClient.TransportFactory,
        makeMedia: @escaping @MainActor () -> any LiveMedia,
        requestIDs: (@MainActor () -> String)? = nil,
        typedOwner: String? = nil,
        typedOwnerEpoch: Int? = nil,
        recovery: VoiceLiveRecovery? = nil,
        hangupWait: @escaping LiveEntryClient.HangupWait = LiveEntryClient.defaultHangupWait,
        answerDeadline: @escaping LiveEntryClient.AnswerDeadline = LiveEntryClient.defaultAnswerDeadline,
        audioDeadline: @escaping LivePeerSession.AudioDeadline = LivePeerSession.defaultAudioDeadline,
        onEvent: @escaping @MainActor (LivePeerEvent) -> Void
    ) {
        client = LiveEntryClient(
            baseURL: baseURL, token: token, transport: transport, hangupWait: hangupWait, answerDeadline: answerDeadline)
        session = LivePeerSession(
            makeMedia: makeMedia,
            broker: client,
            typed: client,
            requestIDs: requestIDs,
            typedOwner: typedOwner,
            typedOwnerEpoch: typedOwnerEpoch,
            recovery: recovery,
            audioDeadline: audioDeadline,
            onEvent: { [weak self] event in
                self?.observe(event)
                onEvent(event)
            })
        client.onEvent = { [weak self] event in self?.receive(event) }
    }

    /// Dan starts a call. This is the only thing that opens a socket. `declaring` is the one source he shares on the offer;
    /// the host starts it at `ready` and a host that does not advertise it gets an audio-only offer. `reserving` keeps a
    /// video section with nothing shared, so he can start either source from the "+" menu during the call; a host that does
    /// not advertise it gets the offer without it (with a declared source) or an audio-only offer. `homeBriefing` is the
    /// Home message Dan opened this call to discuss: it goes on this first offer only, to a host that advertised it, and a
    /// host that cannot take it ends the start (`.briefingUnavailable`, `.staleBriefing`) instead of starting a plain call.
    @discardableResult
    public func start(
        offerVideo: Bool = false, declaring share: LiveShareSource? = nil, reserving: Bool = false,
        homeBriefing: JarvisHomeBriefingRef? = nil
    ) -> Task<Void, Never> {
        session.begin(offerVideo: offerVideo, declaring: share, reserving: reserving, homeBriefing: homeBriefing)
    }

    /// `whenPeerReleased` runs once the call's peer connection has been let go: when the host has heard the hangup (or a
    /// short wait ran out), not when this returns. The microphone and the playback are off at once either way.
    public func hangUp(whenPeerReleased: (@MainActor () -> Void)? = nil) { session.hangUp(whenPeerReleased: whenPeerReleased) }

    /// Before shutting a call down that Dan did not end: the saved conversation is left as it is.
    public func stopSavingConversation() { session.stopSavingConversation() }

    // MARK: From the socket

    private func receive(_ event: LiveEntryEvent) {
        switch event {
        case let .broker(frame):
            session.receive(frame)
        case let .typed(message, stamp):
            deliver(message, stamp: stamp)
        case let .ended(reason, stamp):
            buffered = []
            // The host says this call is over, also for a service restart, which drops the call session it could have
            // handed back. Dan's conversation goes on: the session offers his unsent words and uncertain presses to Chat,
            // and after a failure his next start still asks for it.
            let end = LiveServerFrame(
                jarvisSessionId: stamp.jarvisSessionId, grantId: stamp.grantId, epoch: stamp.epoch,
                event: .sessionEnded(reason: reason, reconnectable: false, retainedCallIds: []))
            session.receive(end)
            // A call whose media had already dropped ignores that frame.
            if reason == "shutdown" {
                session.hostDroppedCall()
                client.release()
            }
        case let .closed(stamp):
            if session.phase == .connecting {
                lostWhileConnecting = stamp
                return
            }
            lose(stamp)
        }
    }

    private func deliver(_ message: VoiceServerMessage, stamp: LiveEntryStamp) {
        switch session.phase {
        case .connecting:
            // The answer is still being applied. Keep the frames of this call only, all of them and in order; a newer call
            // drops the older ones.
            buffered.removeAll { $0.stamp != stamp }
            buffered.append((stamp, message))
        case .live, .degraded:
            if let binding = binding(for: stamp) { session.receiveTyped(message, binding: binding) }
        case .idle, .ended, .fellBack:
            break
        }
    }

    private func binding(for stamp: LiveEntryStamp) -> LiveBinding? {
        guard let binding = session.binding, binding.sessionId == stamp.jarvisSessionId, binding.epoch == stamp.epoch,
              session.callGrantID == stamp.grantId else { return nil }
        return binding
    }

    private func lose(_ stamp: LiveEntryStamp) {
        if let binding = binding(for: stamp) {
            session.typedPathLost(binding: binding)
            session.transportLost()
        }
    }

    // MARK: From the session

    private func observe(_ event: LivePeerEvent) {
        switch event {
        case let .phase(phase):
            switch phase {
            case .live, .degraded:
                let early = buffered
                buffered = []
                for (stamp, message) in early {
                    if let binding = binding(for: stamp) { session.receiveTyped(message, binding: binding) }
                }
                if let stamp = lostWhileConnecting {
                    lostWhileConnecting = nil
                    lose(stamp)
                }
            case .ended, .fellBack:
                buffered = []
                lostWhileConnecting = nil
            case .idle, .connecting:
                break
            }
        case let .ended(end, _):
            // A resumable end (the peer was lost, the call desynchronised) leaves the socket for Dan's own next call on it.
            if !end.reconnectable { client.release() }
        case .fellBack:
            client.release()
        default:
            break
        }
    }

    /// The host gave up resuming, or Dan left: the resumable end is the actual end, and the socket that kept it open for
    /// a new offer is closed with End. Nothing happens while a call is running or connecting.
    public func abandonResumption() {
        switch session.phase {
        case .ended, .fellBack, .idle:
            session.abandonResumption()
            client.release()
        case .connecting, .live, .degraded:
            break
        }
    }
}
