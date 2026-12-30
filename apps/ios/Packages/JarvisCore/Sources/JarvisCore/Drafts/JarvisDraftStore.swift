import Foundation

public enum JarvisDraftKind: String, Codable, Sendable {
    case note, event, mail
}

/// One unsaved edit that is kept on the phone until the server has confirmed it.
public struct JarvisDraftRecord: Codable, Equatable, Sendable, Identifiable {
    public var kind: JarvisDraftKind
    /// The note path or event id, or a local id for a note or event the server does not have yet.
    public var key: String
    /// The server version (note sha or event etag) the edit was made against; nil for something not created yet.
    public var baseVersion: String?
    public var savedAt: Date
    /// Stable for the life of the draft, so a resend can be recognised as the same change.
    public var idempotencyKey: String
    /// Nothing of this exists on the server yet.
    public var isNew: Bool
    /// The full unsaved content, encoded by `init(kind:key:baseVersion:isNew:body:)`.
    public var payload: Data
    /// The background resend found that the item is gone from the server, or the server refused it, and stopped
    /// trying; the owner decides. A new write of the draft clears it unless the writer sets it again.
    public var needsOwner: Bool
    /// The layout of this file. A file with a newer layout than this build knows is set aside, never overwritten.
    public var schemaVersion: Int

    public static let currentSchema = 1

    public var id: String { kind.rawValue + ":" + key }

    public init(kind: JarvisDraftKind, key: String, baseVersion: String?, savedAt: Date = Date(),
                idempotencyKey: String = UUID().uuidString, isNew: Bool, payload: Data, needsOwner: Bool = false) {
        self.schemaVersion = Self.currentSchema
        self.needsOwner = needsOwner
        self.kind = kind
        self.key = key
        self.baseVersion = baseVersion
        self.savedAt = savedAt
        self.idempotencyKey = idempotencyKey
        self.isNew = isNew
        self.payload = payload
    }

    public init<Body: Encodable>(kind: JarvisDraftKind, key: String, baseVersion: String?, savedAt: Date = Date(),
                                 idempotencyKey: String = UUID().uuidString, isNew: Bool, body: Body,
                                 needsOwner: Bool = false) throws {
        let payload = try JarvisDraftStore.encoder().encode(body)
        self.init(kind: kind, key: key, baseVersion: baseVersion, savedAt: savedAt, idempotencyKey: idempotencyKey,
                  isNew: isNew, payload: payload, needsOwner: needsOwner)
    }

    public func body<Body: Decodable>(_ type: Body.Type = Body.self) -> Body? {
        try? JarvisDraftStore.decoder().decode(type, from: payload)
    }
}

public enum JarvisDraftStoreError: Error, Equatable, Sendable {
    /// No account is bound, so there is nowhere a draft may be kept.
    case noAccount
}

/// The drafts of unsaved note, event and mail edits, one file per draft in the app's own Application Support folder, in a
/// subfolder of the account that is bound. A file is written atomically and protected until the first unlock; the
/// folder is excluded from the device backup. Without a bound account nothing is read, listed or written, and signing
/// out only unbinds: the drafts stay on disk for the next sign-in of the same account.
/// A draft is removed only when the server has confirmed its content: `remove` is called by the code that saw the
/// confirmation, and `removeIfUnchanged` keeps a newer draft written while an older one was being sent.
public final class JarvisDraftStore: @unchecked Sendable {
    /// Posted after any draft is written or removed, so lists can refresh their marks.
    public static let didChange = Notification.Name("JarvisDraftStoreDidChange")

    /// The app's store: `Application Support/Jarvis/Drafts`, never an iCloud or shared container.
    public static let shared = JarvisDraftStore(
        directory: FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
            .appendingPathComponent("Jarvis", isDirectory: true).appendingPathComponent("Drafts", isDirectory: true)
            ?? FileManager.default.temporaryDirectory.appendingPathComponent("JarvisDrafts", isDirectory: true)
    )

    static func encoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        encoder.outputFormatting = [.sortedKeys]
        return encoder
    }

    static func decoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        return decoder
    }

    private let root: URL
    private let lock = NSLock()
    private var account: String?
    private var ended = 0
    private var claimed = Set<String>()
    private var holders: [String: UUID] = [:]

    /// `directory` is the folder that holds one subfolder per account.
    public init(directory: URL, account: String? = nil) {
        self.root = directory
        self.account = account
    }

    public var currentAccount: String? { lock.withLock { account } }

    /// How many sign-ins have ended. Work begun before the latest one must not read or write the drafts again.
    public var endedSignIns: Int { lock.withLock { ended } }

    /// Binds the store to the signed-in account, or to none (`nil`) on sign-out. Nothing is deleted either way.
    public func bind(account newAccount: String?) {
        let changed: Bool = lock.withLock {
            guard account != newAccount else { return false }
            if account != nil { ended += 1 }
            account = newAccount
            return true
        }
        if changed { Self.announce() }
    }

    /// Writes the draft, replacing an earlier one with the same key. Throws when it could not be stored, so the caller
    /// never tells the owner a draft is kept when it is not.
    public func write(_ record: JarvisDraftRecord) throws {
        let data = try Self.encoder().encode(record)
        try lock.withLock {
            guard let directory = accountDirectory() else { throw JarvisDraftStoreError.noAccount }
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            Self.excludeFromBackup(root)
            let target = Self.url(directory, record.kind, record.key)
            #if canImport(Darwin)
            try data.write(to: target, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try data.write(to: target, options: .atomic)
            #endif
        }
        Self.announce()
    }

    public func read(_ kind: JarvisDraftKind, key: String) -> JarvisDraftRecord? {
        lock.withLock {
            guard let directory = accountDirectory() else { return nil }
            return load(Self.url(directory, kind, key), kind: kind, key: key)
        }
    }

    /// Every stored draft of a kind in the bound account, newest first.
    public func all(_ kind: JarvisDraftKind) -> [JarvisDraftRecord] {
        let prefix = kind.rawValue + "-"
        let records: [JarvisDraftRecord] = lock.withLock {
            guard let directory = accountDirectory() else { return [] }
            let urls = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
            return urls
                .filter { $0.pathExtension == "json" && $0.lastPathComponent.hasPrefix(prefix) }
                .compactMap { load($0, kind: kind, key: nil) }
        }
        return records.sorted { $0.savedAt > $1.savedAt }
    }

    public func remove(_ kind: JarvisDraftKind, key: String) {
        let removed: Bool = lock.withLock {
            guard let directory = accountDirectory() else { return false }
            return removeFile(Self.url(directory, kind, key))
        }
        if removed { Self.announce() }
    }

    /// Removes the draft after the server confirmed what was sent, unless a newer one has been stored since. The
    /// comparison and the removal happen under one lock, so a write in between cannot be lost.
    @discardableResult
    public func removeIfUnchanged(_ sent: JarvisDraftRecord) -> Bool {
        let removed: Bool = lock.withLock {
            guard let directory = accountDirectory() else { return false }
            let target = Self.url(directory, sent.kind, sent.key)
            guard let current = load(target, kind: sent.kind, key: sent.key), current.payload == sent.payload else { return false }
            return removeFile(target)
        }
        if removed { Self.announce() }
        return removed
    }

    /// True while the stored draft still holds what `sent` holds: it was not discarded or replaced meanwhile.
    public func isUnchanged(_ sent: JarvisDraftRecord) -> Bool {
        read(sent.kind, key: sent.key)?.payload == sent.payload
    }

    /// Marks the draft as waiting for the owner, unless it was replaced or removed since `sent` was read. `payload`, when
    /// given, replaces the content in the same write, such as a note draft that now records the text the server refused.
    @discardableResult
    public func markNeedsOwner(_ sent: JarvisDraftRecord, payload: Data? = nil) -> Bool {
        let marked: Bool = lock.withLock {
            guard let directory = accountDirectory() else { return false }
            let target = Self.url(directory, sent.kind, sent.key)
            guard var current = load(target, kind: sent.kind, key: sent.key), current.payload == sent.payload else { return false }
            current.needsOwner = true
            if let payload { current.payload = payload }
            guard let data = try? Self.encoder().encode(current) else { return false }
            #if canImport(Darwin)
            return (try? data.write(to: target, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])) != nil
            #else
            return (try? data.write(to: target, options: .atomic)) != nil
            #endif
        }
        if marked { Self.announce() }
        return marked
    }

    /// A page that is open on a draft sends it itself; the background resend leaves claimed drafts alone.
    public func claim(_ kind: JarvisDraftKind, key: String) {
        lock.withLock { _ = claimed.insert(kind.rawValue + ":" + key) }
    }

    public func release(_ kind: JarvisDraftKind, key: String) {
        lock.withLock { _ = claimed.remove(kind.rawValue + ":" + key) }
    }

    public func isClaimed(_ kind: JarvisDraftKind, key: String) -> Bool {
        lock.withLock { claimed.contains(kind.rawValue + ":" + key) }
    }

    /// The newest editor to open a draft holds it, so an older one whose send ends later leaves the file alone.
    public func hold(_ kind: JarvisDraftKind, key: String) -> UUID {
        let token = UUID()
        lock.withLock { holders[kind.rawValue + ":" + key] = token }
        return token
    }

    public func isHeld(_ kind: JarvisDraftKind, key: String, by token: UUID) -> Bool {
        lock.withLock { holders[kind.rawValue + ":" + key] == token }
    }

    /// Callers hold the lock. The bound account's folder; the account id is hashed so it never shapes a path.
    private func accountDirectory() -> URL? {
        guard let account else { return nil }
        return root.appendingPathComponent(Self.fingerprint(account), isDirectory: true)
    }

    private func removeFile(_ target: URL) -> Bool {
        guard FileManager.default.fileExists(atPath: target.path) else { return false }
        return (try? FileManager.default.removeItem(at: target)) != nil
    }

    /// Callers hold the lock. A file that cannot be read for now (locked storage) is skipped. A file that is there but
    /// does not decode, or that a newer build wrote, is renamed aside so it is kept and never overwritten.
    private func load(_ url: URL, kind: JarvisDraftKind, key: String?) -> JarvisDraftRecord? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        guard let record = try? Self.decoder().decode(JarvisDraftRecord.self, from: data),
              record.schemaVersion <= JarvisDraftRecord.currentSchema else {
            let aside = url.deletingPathExtension().appendingPathExtension("unreadable-\(Int(Date().timeIntervalSince1970))")
            try? FileManager.default.moveItem(at: url, to: aside)
            return nil
        }
        guard record.kind == kind, key == nil || record.key == key else { return nil }
        return record
    }

    private static func fingerprint(_ text: String) -> String {
        var hash: UInt64 = 0xcbf2_9ce4_8422_2325
        for byte in text.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 0x0000_0100_0000_01b3
        }
        let digits = String(hash, radix: 16)
        return String(repeating: "0", count: max(0, 16 - digits.count)) + digits
    }

    /// A fixed-length name, so a long note path still fits; the key inside the file is checked on every read.
    private static func url(_ directory: URL, _ kind: JarvisDraftKind, _ key: String) -> URL {
        directory.appendingPathComponent(kind.rawValue + "-" + fingerprint(key) + ".json")
    }

    private static func excludeFromBackup(_ folder: URL) {
        #if canImport(Darwin)
        var attributes = URLResourceValues()
        attributes.isExcludedFromBackup = true // Drafts belong to this phone and are never copied to iCloud.
        var location = folder
        try? location.setResourceValues(attributes)
        #endif
    }

    private static func announce() {
        NotificationCenter.default.post(name: didChange, object: nil)
    }
}
