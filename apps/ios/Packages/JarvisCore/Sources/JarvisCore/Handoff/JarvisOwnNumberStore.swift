import Foundation

/// Dan's own number for drafting a text to himself, kept on this device only after he chose to remember it.
/// It is tied to the signed-in owner: another account never reads it, and meeting one removes it.
public struct JarvisOwnNumberStore: Sendable {
    public enum Failure: Error, Equatable { case noOwner, invalidNumber }

    private struct Saved: Codable {
        let owner: String
        let number: String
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
        return JarvisMessageDraft.phoneNumber(saved.number)
    }

    public func save(_ number: String, owner: String?) async throws {
        guard let owner, !owner.isEmpty else { throw Failure.noOwner }
        guard let phone = JarvisMessageDraft.phoneNumber(number) else { throw Failure.invalidNumber }
        let data = try JSONEncoder().encode(Saved(owner: owner, number: phone))
        try await storage.write(String(decoding: data, as: UTF8.self))
    }

    public func remove() async throws {
        try await storage.delete()
    }
}
