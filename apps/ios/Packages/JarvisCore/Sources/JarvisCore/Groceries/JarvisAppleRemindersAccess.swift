import Foundation

/// Apple Reminders as the grocery bridge sees it. The iPhone implements it with EventKit; identifiers here stay on the
/// phone and never reach Jarvis.
public enum JarvisAppleRemindersAuthorization: Sendable, Equatable {
    case notDetermined, denied, restricted, fullAccess
}

public struct JarvisAppleReminderList: Identifiable, Equatable, Sendable {
    public let id: String
    public let sourceID: String
    public let title: String
    public let sourceTitle: String
    public let isEditable: Bool

    public init(id: String, sourceID: String, title: String, sourceTitle: String, isEditable: Bool = true) {
        self.id = id
        self.sourceID = sourceID
        self.title = title
        self.sourceTitle = sourceTitle
        self.isEditable = isEditable
    }
}

public struct JarvisAppleReminder: Equatable, Sendable {
    public var id: String
    public var externalID: String?
    public var title: String
    public var isCompleted: Bool
    public var createdAt: Date?
    public var modifiedAt: Date?
    public var completedAt: Date?

    public init(id: String, externalID: String? = nil, title: String, isCompleted: Bool = false,
                createdAt: Date? = nil, modifiedAt: Date? = nil, completedAt: Date? = nil) {
        self.id = id
        self.externalID = externalID
        self.title = title
        self.isCompleted = isCompleted
        self.createdAt = createdAt
        self.modifiedAt = modifiedAt
        self.completedAt = completedAt
    }

    /// Opaque and stable across unchanged reads. Apple's modification time is part of it, so a change and change back
    /// is still a change.
    public var revision: String {
        let stamp = { (date: Date?) in date.map { String(Int64(($0.timeIntervalSince1970 * 1_000).rounded())) } ?? "" }
        let fields = [title, isCompleted ? "1" : "0", stamp(modifiedAt), stamp(completedAt)]
        let bytes = Array(fields.map { "\($0.utf8.count):\($0)" }.joined().utf8)
        let fnv = { (basis: UInt64) in bytes.reduce(basis) { ($0 ^ UInt64($1)) &* 1_099_511_628_211 } }
        return String(format: "%016llx%016llx", fnv(0xcbf2_9ce4_8422_2325), fnv(0x6c62_272e_07bb_0142))
    }
}

public enum JarvisAppleRemindersError: Error, Equatable, Sendable {
    case accessDenied, listMissing, itemMissing, changed, readOnly, unreadable
}

public protocol JarvisAppleRemindersAccess: Sendable {
    func authorization() async -> JarvisAppleRemindersAuthorization
    func requestAccess() async -> JarvisAppleRemindersAuthorization
    /// Asks iOS to pull changes others made to shared lists.
    func refreshSources() async
    /// Editable lists with names and accounts only; their items are never read here.
    func editableLists() async -> [JarvisAppleReminderList]
    /// The list with exactly this identity, or nil. Never looks a list up by name.
    func list(id: String, sourceID: String) async -> JarvisAppleReminderList?
    /// Items of exactly this list. Throws rather than returning a partial or empty list.
    func reminders(listID: String) async throws -> [JarvisAppleReminder]
    /// An unsaved new reminder, so its identity can be recorded before Apple holds it.
    func draft(title: String, listID: String) async throws -> String
    func saveDraft(_ id: String, listID: String) async throws -> String
    /// Writes only while the reminder is still in this list as `expected`; every other field stays as Apple holds it.
    func update(listID: String, expected: JarvisAppleReminder, title: String?, completed: Bool?) async throws
}
