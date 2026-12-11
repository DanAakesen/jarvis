import Foundation

public enum JarvisDraftKind: String, Codable, Sendable {
    case note, event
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

    public var id: String { kind.rawValue + ":" + key }

    public init(kind: JarvisDraftKind, key: String, baseVersion: String?, savedAt: Date = Date(),
                idempotencyKey: String = UUID().uuidString, isNew: Bool, payload: Data) {
        self.kind = kind
        self.key = key
        self.baseVersion = baseVersion
        self.savedAt = savedAt
        self.idempotencyKey = idempotencyKey
        self.isNew = isNew
        self.payload = payload
    }

    public init<Body: Encodable>(kind: JarvisDraftKind, key: String, baseVersion: String?, savedAt: Date = Date(),
                                 idempotencyKey: String = UUID().uuidString, isNew: Bool, body: Body) throws {
        let payload = try JarvisDraftStore.encoder().encode(body)
        self.init(kind: kind, key: key, baseVersion: baseVersion, savedAt: savedAt, idempotencyKey: idempotencyKey,
                  isNew: isNew, payload: payload)
    }

    public func body<Body: Decodable>(_ type: Body.Type = Body.self) -> Body? {
        try? JarvisDraftStore.decoder().decode(type, from: payload)
    }
}

/// The drafts of unsaved note and event edits, one file per draft in the app's own Application Support folder. A file is
/// written atomically, protected until the first unlock, and left in the normal device backup so a restore keeps it.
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

    private let directory: URL
    private let lock = NSLock()
    private var claimed = Set<String>()

    public init(directory: URL) {
        self.directory = directory
    }

    /// Writes the draft, replacing an earlier one with the same key. Throws when it could not be stored, so the caller
    /// never tells the owner a draft is kept when it is not.
    public func write(_ record: JarvisDraftRecord) throws {
        let data = try Self.encoder().encode(record)
        let target = url(record.kind, record.key)
        try lock.withLock {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            #if canImport(Darwin)
            try data.write(to: target, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try data.write(to: target, options: .atomic)
            #endif
        }
        Self.announce()
    }

    public func read(_ kind: JarvisDraftKind, key: String) -> JarvisDraftRecord? {
        let target = url(kind, key)
        let record = lock.withLock { load(target) }
        guard let record, record.kind == kind, record.key == key else { return nil }
        return record
    }

    /// Every stored draft of a kind, newest first.
    public func all(_ kind: JarvisDraftKind) -> [JarvisDraftRecord] {
        let prefix = kind.rawValue + "-"
        let records: [JarvisDraftRecord] = lock.withLock {
            let urls = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
            return urls
                .filter { $0.pathExtension == "json" && $0.lastPathComponent.hasPrefix(prefix) }
                .compactMap { load($0) }
        }
        return records.filter { $0.kind == kind }.sorted { $0.savedAt > $1.savedAt }
    }

    public func remove(_ kind: JarvisDraftKind, key: String) {
        let target = url(kind, key)
        let removed: Bool = lock.withLock {
            guard FileManager.default.fileExists(atPath: target.path) else { return false }
            return (try? FileManager.default.removeItem(at: target)) != nil
        }
        if removed { Self.announce() }
    }

    /// Removes the draft after the server confirmed what was sent, unless a newer one has been stored since.
    @discardableResult
    public func removeIfUnchanged(_ sent: JarvisDraftRecord) -> Bool {
        guard let current = read(sent.kind, key: sent.key), current.payload == sent.payload else { return false }
        remove(sent.kind, key: sent.key)
        return true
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

    private func load(_ url: URL) -> JarvisDraftRecord? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? Self.decoder().decode(JarvisDraftRecord.self, from: data)
    }

    /// A fixed-length name, so a long note path still fits; the key inside the file is checked on every read.
    private func url(_ kind: JarvisDraftKind, _ key: String) -> URL {
        var hash: UInt64 = 0xcbf2_9ce4_8422_2325
        for byte in key.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 0x0000_0100_0000_01b3
        }
        let digits = String(hash, radix: 16)
        let name = String(repeating: "0", count: max(0, 16 - digits.count)) + digits
        return directory.appendingPathComponent(kind.rawValue + "-" + name + ".json")
    }

    private static func announce() {
        NotificationCenter.default.post(name: didChange, object: nil)
    }
}
