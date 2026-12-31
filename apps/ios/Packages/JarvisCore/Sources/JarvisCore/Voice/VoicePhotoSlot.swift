import Foundation

/// The photo in Voice's window slot and how far it got. Every outcome names the send it belongs to, so a late one of an
/// earlier photo never touches a newer one.
public struct VoicePhotoSlot: Equatable, Sendable {
    public enum Delivery: Equatable, Sendable {
        case sending, sent
        /// The call's session was replaced on the way, so Jarvis may not have it. Only Dan sends it again.
        case interrupted
    }

    private struct Send: Equatable, Sendable {
        let id: String
        let sessionID: String
        var delivery: Delivery
    }

    public private(set) var photo: Data?
    private var send: Send?

    public init() {}

    public var delivery: Delivery? { send?.delivery }

    public mutating func begin(_ photo: Data, id: String, sessionID: String) {
        self.photo = photo
        send = Send(id: id, sessionID: sessionID, delivery: .sending)
    }

    public mutating func delivered(_ id: String) { settle(id, .sent) }

    public mutating func interrupted(_ id: String) { settle(id, .interrupted) }

    public mutating func failed(_ id: String) {
        if send?.id == id { close() }
    }

    /// The call has `sessionID` now: a photo still on its way to another one stops waiting at once.
    public mutating func sessionReady(_ sessionID: String) {
        if let send, send.sessionID != sessionID { interrupted(send.id) }
    }

    public mutating func close() {
        photo = nil
        send = nil
    }

    private mutating func settle(_ id: String, _ delivery: Delivery) {
        guard send?.id == id, send?.delivery == .sending else { return }
        send?.delivery = delivery
    }
}

public extension JarvisClient {
    /// Sends a photo Dan took, once, to the voice session it was taken for, or not at all. True when it was handed to
    /// that session and it is still the open one; false when the session was replaced, so nothing is claimed and no
    /// failure of it is reported. A request already on its way is not recalled.
    func sendVoicePhoto(
        _ jpeg: Data, question: String, itemID: String, sessionID: String, to session: VoiceSessionClient
    ) async throws -> Bool {
        do {
            guard let frame = try await uploadVoiceFrame(
                sessionId: sessionID, jpeg: jpeg, question: question, turnId: itemID,
                whileShared: { session.isCurrentSession(sessionID) })
            else { return false }
            let context = try VoiceScreenContext(
                source: .camera, capturedAt: frame.capturedAt, question: question, frameId: frame.frameId,
                itemId: itemID)
            guard try await session.sendScreenContext(context, sessionID: sessionID) else { return false }
        } catch {
            guard session.isCurrentSession(sessionID) else { return false }
            throw error
        }
        return session.isCurrentSession(sessionID)
    }
}
