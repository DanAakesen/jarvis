import Foundation
import JarvisCore
import Security

public enum KeychainTokenStoreError: Error, Equatable, Sendable {
    case missingService
    case invalidData
    case keychainStatus(OSStatus)
}

public struct KeychainTokenStore: TokenStore {
    /// Held by every change, so a comparison and its removal are one step. Only the app process changes these items.
    private static let changes = NSLock()
    /// A refused token that could not be removed. It is still stored but no longer counts as a sign-in.
    nonisolated(unsafe) private static var refusedButKept: String?

    private let service: String
    private let account: String
    private let sessionOwnerID: (@MainActor @Sendable () -> String?)?

    public init(
        service: String? = Bundle.main.bundleIdentifier,
        account: String = "owner-session",
        sessionOwnerID: (@MainActor @Sendable () -> String?)? = nil
    ) throws {
        guard let service, !service.isEmpty else {
            throw KeychainTokenStoreError.missingService
        }
        self.service = service
        self.account = account
        self.sessionOwnerID = sessionOwnerID
    }

    public func read() async throws -> String? {
        try await readSession(includingOwner: false)?.token
    }

    /// The ID travels with the session, so overwriting or deleting it cannot leave a previous
    /// owner's identity behind. The token format stays the same and no draft is persisted.
    func readSession(includingOwner: Bool = true) async throws -> (token: String, ownerID: String?)? {
        try storedSession(includingOwner: includingOwner)
    }

    private func storedSession(includingOwner: Bool) throws -> (token: String, ownerID: String?)? {
        var query = baseQuery
        query[kSecReturnData as String] = true
        if includingOwner { query[kSecReturnAttributes as String] = true }
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else {
            throw KeychainTokenStoreError.keychainStatus(status)
        }
        let attributes = includingOwner ? result as? [String: Any] : nil
        let data = includingOwner ? attributes?[kSecValueData as String] as? Data : result as? Data
        guard let data, let token = String(data: data, encoding: .utf8) else {
            throw KeychainTokenStoreError.invalidData
        }
        let owner = attributes?[kSecAttrGeneric as String] as? Data
        return (token, owner.flatMap { String(data: $0, encoding: .utf8) })
    }

    public func write(_ token: String) async throws {
        let data = Data(token.utf8)
        var attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        if account == "owner-session" {
            let owner = await sessionOwnerID?()
            attributes[kSecAttrGeneric as String] = Data((owner ?? "").utf8)
        }
        try Self.changes.withLock { try save(attributes) }
    }

    private func save(_ attributes: [String: Any]) throws {
        let updateStatus = SecItemUpdate(baseQuery as CFDictionary, attributes as CFDictionary)
        if updateStatus == errSecSuccess { return }
        guard updateStatus == errSecItemNotFound else {
            throw KeychainTokenStoreError.keychainStatus(updateStatus)
        }

        var addQuery = baseQuery
        addQuery.merge(attributes) { _, value in value }
        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        if addStatus == errSecSuccess { return }
        if addStatus == errSecDuplicateItem {
            let retryStatus = SecItemUpdate(baseQuery as CFDictionary, attributes as CFDictionary)
            if retryStatus == errSecSuccess { return }
            throw KeychainTokenStoreError.keychainStatus(retryStatus)
        }
        throw KeychainTokenStoreError.keychainStatus(addStatus)
    }

    public func delete() async throws {
        try Self.changes.withLock { try removeItem() }
    }

    public func delete(matching token: String) async throws -> Bool {
        try Self.changes.withLock {
            guard let stored = try storedSession(includingOwner: false) else { return true }
            guard stored.token == token else { return false }
            do { try removeItem() } catch {
                Self.refusedButKept = token
                throw TokenStoreRemovalError()
            }
            return true
        }
    }

    /// Read in place, so a caller can name the sign-in it is leaving before anything else runs.
    func storedToken() throws -> String? {
        try Self.changes.withLock { try storedSession(includingOwner: false)?.token }
    }

    /// False once no usable sign-in is stored. A store that cannot be read is taken to still hold one.
    func holdsSession() -> Bool {
        Self.changes.withLock {
            do {
                guard let stored = try storedSession(includingOwner: false) else { return false }
                return stored.token != Self.refusedButKept
            } catch {
                return true
            }
        }
    }

    private func removeItem() throws {
        let status = SecItemDelete(baseQuery as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainTokenStoreError.keychainStatus(status)
        }
    }

    private var baseQuery: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: false,
        ]
    }
}
