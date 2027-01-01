import Foundation

/// Which Contacts card is Dan: only its local identifier, kept on this device after he chose it.
/// It is tied to the signed-in owner: another account never reads it, and meeting one removes it.
public struct JarvisOwnCardStore: Sendable {
    public enum Failure: Error, Equatable { case noOwner }

    private struct Saved: Codable {
        let owner: String
        let contactID: String
    }

    private let storage: any TokenStore

    public init(storage: any TokenStore) {
        self.storage = storage
    }

    public func read(owner: String?) async -> String? {
        guard let owner, !owner.isEmpty, let value = try? await storage.read() else { return nil }
        guard let saved = try? JSONDecoder().decode(Saved.self, from: Data(value.utf8)), saved.owner == owner else {
            try? await storage.delete()
            return nil
        }
        return saved.contactID
    }

    public func save(_ contactID: String, owner: String?) async throws {
        guard let owner, !owner.isEmpty else { throw Failure.noOwner }
        let data = try JSONEncoder().encode(Saved(owner: owner, contactID: contactID))
        try await storage.write(String(decoding: data, as: UTF8.self))
    }

    public func remove() async throws {
        try await storage.delete()
    }
}
