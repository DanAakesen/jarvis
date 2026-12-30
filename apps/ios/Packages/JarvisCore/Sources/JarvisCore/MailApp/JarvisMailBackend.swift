import Foundation

/// How Mail reaches the service. The app uses `JarvisMailClient`; tests use a fake.
public struct JarvisMailBackend: Sendable {
    public var status: @Sendable () async throws -> JarvisMailStatus
    public var adapter: @Sendable (_ accountId: String) -> any JarvisMailAdapter
    public var pendingSends: any JarvisMailPendingSendStore
    public var followedSends: any JarvisMailFollowedSendKeeping

    public init(status: @escaping @Sendable () async throws -> JarvisMailStatus,
                adapter: @escaping @Sendable (_ accountId: String) -> any JarvisMailAdapter,
                pendingSends: any JarvisMailPendingSendStore,
                followedSends: any JarvisMailFollowedSendKeeping) {
        self.status = status
        self.adapter = adapter
        self.pendingSends = pendingSends
        self.followedSends = followedSends
    }

    public init(client: JarvisClient) {
        self.init(status: { try await JarvisMailClient.status(client: client) },
                  adapter: { JarvisMailClient(client: client, accountId: $0) },
                  pendingSends: JarvisMailUserDefaultsPendingSendStore(),
                  followedSends: JarvisMailUserDefaultsFollowedSends())
    }
}

/// Sends the service has recorded but not finished, as send id to account id. Ids only, never mail content.
public protocol JarvisMailFollowedSendKeeping: Sendable {
    func load() -> [String: String]
    func save(_ sends: [String: String])
}

public struct JarvisMailUserDefaultsFollowedSends: JarvisMailFollowedSendKeeping, @unchecked Sendable {
    private static let key = "jarvis.mail.followedSends"
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public func load() -> [String: String] {
        defaults.dictionary(forKey: Self.key) as? [String: String] ?? [:]
    }

    public func save(_ sends: [String: String]) {
        defaults.set(sends, forKey: Self.key)
    }
}

/// The last Inbox page, kept on the phone so Mail opens at once and still reads offline.
public struct JarvisMailSnapshot: Codable, Equatable, Sendable {
    public var accountId: String
    public var savedAt: Date
    public var rows: [JarvisMailRow]

    public init(accountId: String, savedAt: Date, rows: [JarvisMailRow]) {
        self.accountId = accountId
        self.savedAt = savedAt
        self.rows = rows
    }
}

public protocol JarvisMailSnapshotKeeping: Sendable {
    func load() async -> JarvisMailSnapshot?
    func save(_ snapshot: JarvisMailSnapshot) async
}

/// The snapshot lives in the signed-in owner's on-device cache, which sign-out clears.
public struct JarvisMailCacheSnapshots: JarvisMailSnapshotKeeping {
    private static let key = "mail:inbox"
    private let cache: JarvisCache

    public init(cache: JarvisCache) {
        self.cache = cache
    }

    public func load() async -> JarvisMailSnapshot? {
        guard let entry = await cache.read(Self.key) else { return nil }
        return try? JSONDecoder().decode(JarvisMailSnapshot.self, from: entry.data)
    }

    public func save(_ snapshot: JarvisMailSnapshot) async {
        guard let session = await cache.session(), let data = try? JSONEncoder().encode(snapshot) else { return }
        await cache.write(data: data, validator: nil, key: Self.key, session: session)
    }
}

/// The text of a compose, here or in its Gmail draft.
public struct JarvisMailDraftText: Codable, Equatable, Sendable {
    public var to: String
    public var cc: String
    public var subject: String
    public var body: String
}

/// An unsent compose, kept on the phone until it is sent.
public struct JarvisMailDraftRecord: Codable, Equatable, Sendable {
    public var accountId: String
    public var mode: JarvisMailDraftMode
    public var threadId: String?
    public var messageId: String?
    public var sourceRevision: String?
    public var quote: String
    public var to: String
    public var cc: String
    public var subject: String
    public var body: String
    public var draftId: String?
    public var revision: String?
    /// Fields Dan typed in; the service never overwrites these.
    public var touched: Set<String>
    /// Something here is not yet saved in the Gmail draft.
    public var isUnsaved: Bool
    /// Its Gmail draft was removed elsewhere: kept here only, until Dan reviews it to send.
    public var isRemoved: Bool?
    /// What the Gmail draft held when this iPhone last read or wrote it.
    public var base: JarvisMailDraftText?
    /// Gmail's text moved where this iPhone's did too: nothing is written until Dan reviews.
    public var isConflicted: Bool?
    /// Files that went with a removed Gmail draft.
    public var lostFiles: [String]?
    /// Names of the files in the Gmail draft, so a removal found later can still name them.
    public var files: [String]?
    /// Text being written to Gmail with no answer yet, so it may or may not be in the draft.
    public var maybeWritten: JarvisMailDraftText?
}

public protocol JarvisMailDraftKeeping: Sendable {
    func load(_ key: String) -> JarvisMailDraftRecord?
    func save(_ record: JarvisMailDraftRecord, key: String)
    func remove(_ key: String)
    /// Every kept compose with its key, the latest written first.
    func all() -> [(key: String, record: JarvisMailDraftRecord)]
    /// The same drafts for the current sign-in only.
    func forThisSignIn() -> any JarvisMailDraftKeeping
    /// The sign-in this was made for has ended: it reads and writes nothing more, and nor may its owner write to Gmail.
    var hasEnded: Bool { get }
}

extension JarvisMailDraftKeeping {
    public func forThisSignIn() -> any JarvisMailDraftKeeping { self }
    public var hasEnded: Bool { false }
}

/// Unsent text in the app's protected, account-bound draft store.
public struct JarvisMailDraftFiles: JarvisMailDraftKeeping {
    private let store: JarvisDraftStore
    private var signIn: Int?

    public init(store: JarvisDraftStore = .shared) {
        self.store = store
    }

    public func forThisSignIn() -> any JarvisMailDraftKeeping {
        var files = self
        files.signIn = store.endedSignIns
        return files
    }

    public var hasEnded: Bool { signIn.map { $0 != store.endedSignIns } ?? false }

    public func load(_ key: String) -> JarvisMailDraftRecord? {
        guard !hasEnded else { return nil }
        return store.read(.mail, key: key)?.body(JarvisMailDraftRecord.self)
    }

    public func save(_ record: JarvisMailDraftRecord, key: String) {
        guard !hasEnded, let entry = try? JarvisDraftRecord(kind: .mail, key: key, baseVersion: record.revision,
                                                            isNew: record.draftId == nil, body: record) else { return }
        try? store.write(entry)
    }

    public func remove(_ key: String) {
        guard !hasEnded else { return }
        store.remove(.mail, key: key)
    }

    public func all() -> [(key: String, record: JarvisMailDraftRecord)] {
        guard !hasEnded else { return [] }
        return store.all(.mail).compactMap { entry in entry.body(JarvisMailDraftRecord.self).map { (entry.key, $0) } }
    }
}
