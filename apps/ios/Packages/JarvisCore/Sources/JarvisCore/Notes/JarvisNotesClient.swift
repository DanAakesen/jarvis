import Foundation
import Observation

public struct VaultNoteSummary: Codable, Equatable, Sendable, Identifiable {
    public let path: String
    public let title: String
    public let folder: String
    public let directory: String
    public let updatedAt: String

    public init(path: String, title: String, folder: String, directory: String, updatedAt: String) {
        self.path = path
        self.title = title
        self.folder = folder
        self.directory = directory
        self.updatedAt = updatedAt
    }

    public var id: String { path }
}

public enum JarvisInboxScope: String, Codable, Equatable, Sendable {
    case work
    case personal
}

public enum JarvisInboxFeedback: String, Codable, Equatable, Sendable {
    case up
    case down
}

public struct JarvisInboxItem: Decodable, Equatable, Sendable, Identifiable {
    public let id: String
    public let path: String
    public let title: String
    public let excerpt: String
    public let scope: JarvisInboxScope?
    public let date: String?
    public let closed: Bool
    public let createdAt: String?
    public let lastNudgedAt: String?
    public let lastFeedback: JarvisInboxFeedback?
    public let lastFeedbackAt: String?

    public init(
        id: String,
        path: String,
        title: String,
        excerpt: String,
        scope: JarvisInboxScope? = nil,
        date: String? = nil,
        closed: Bool = false,
        createdAt: String? = nil,
        lastNudgedAt: String? = nil,
        lastFeedback: JarvisInboxFeedback? = nil,
        lastFeedbackAt: String? = nil
    ) {
        self.id = id
        self.path = path
        self.title = title
        self.excerpt = excerpt
        self.scope = scope
        self.date = date
        self.closed = closed
        self.createdAt = createdAt
        self.lastNudgedAt = lastNudgedAt
        self.lastFeedback = lastFeedback
        self.lastFeedbackAt = lastFeedbackAt
    }

    public static func validID(_ id: String) -> Bool {
        id.range(of: "^[0-9a-f]{8,32}$", options: .regularExpression) != nil
    }

    public static func validSha(_ sha: String) -> Bool {
        sha.range(of: "^[0-9a-f]{40}$", options: .regularExpression) != nil
    }

    public static func isClosedPath(_ path: String, forLivePath livePath: String) -> Bool {
        guard livePath.hasPrefix("Inbox/"), livePath.hasSuffix(".md"), livePath.count <= 180,
              path.hasPrefix("Inbox/Closed/"), path.hasSuffix(".md"), path.count <= 180 else {
            return false
        }
        let liveFile = livePath.dropFirst("Inbox/".count)
        let closedFile = path.dropFirst("Inbox/Closed/".count)
        guard !liveFile.contains("/"), !liveFile.hasPrefix("."),
              !closedFile.contains("/"), !closedFile.hasPrefix(".") else {
            return false
        }
        let liveStem = liveFile.dropLast(".md".count)
        let closedStem = closedFile.dropLast(".md".count)
        guard !liveStem.isEmpty, !closedStem.isEmpty else { return false }
        if closedStem == liveStem {
            return true
        }
        guard closedStem.hasPrefix(liveStem) else { return false }
        let suffix = closedStem.dropFirst(liveStem.count)
        guard suffix.first == " " else { return false }
        let digits = suffix.dropFirst()
        guard !digits.isEmpty, digits.first != "0",
              digits.allSatisfy({ $0.isASCII && $0.isNumber }),
              let copy = Int(digits), copy >= 2 else {
            return false
        }
        return true
    }

    public var isValid: Bool {
        Self.validID(id) &&
            path.hasPrefix("Inbox/") && path.hasSuffix(".md") && path.count <= 180 &&
            !path.split(separator: "/").contains("..") && title.count <= 120 && excerpt.count <= 280 &&
            (date.map { $0.range(of: "^\\d{4}-\\d{2}-\\d{2}$", options: .regularExpression) != nil } ?? true) &&
            (createdAt.map(JarvisNotesLogic.isISODateTime) ?? true) &&
            (lastNudgedAt.map(JarvisNotesLogic.isISODateTime) ?? true) &&
            (lastFeedbackAt.map(JarvisNotesLogic.isISODateTime) ?? true)
    }
}

public struct JarvisInboxItemDetail: Decodable, Equatable, Sendable, Identifiable {
    public let id: String
    public let path: String
    public let title: String
    public let excerpt: String
    public let scope: JarvisInboxScope?
    public let date: String?
    public let closed: Bool
    public let createdAt: String?
    public let lastNudgedAt: String?
    public let lastFeedback: JarvisInboxFeedback?
    public let lastFeedbackAt: String?
    public let sha: String
    public let content: String

    public init(
        summary: JarvisInboxItem,
        sha: String,
        content: String
    ) {
        id = summary.id
        path = summary.path
        title = summary.title
        excerpt = summary.excerpt
        scope = summary.scope
        date = summary.date
        closed = summary.closed
        createdAt = summary.createdAt
        lastNudgedAt = summary.lastNudgedAt
        lastFeedback = summary.lastFeedback
        lastFeedbackAt = summary.lastFeedbackAt
        self.sha = sha
        self.content = content
    }

    public var summary: JarvisInboxItem {
        JarvisInboxItem(
            id: id,
            path: path,
            title: title,
            excerpt: excerpt,
            scope: scope,
            date: date,
            closed: closed,
            createdAt: createdAt,
            lastNudgedAt: lastNudgedAt,
            lastFeedback: lastFeedback,
            lastFeedbackAt: lastFeedbackAt
        )
    }

    public var isValid: Bool {
        summary.isValid && JarvisInboxItem.validSha(sha) && JarvisNotesLogic.validNoteText(content)
    }
}

public struct JarvisInboxItemUpdate: Equatable, Sendable {
    public let item: JarvisInboxItem
    public let sha: String?
    public let content: String?

    public init(item: JarvisInboxItem, sha: String? = nil, content: String? = nil) {
        self.item = item
        self.sha = sha
        self.content = content
    }

    public var detail: JarvisInboxItemDetail? {
        guard let sha, let content else { return nil }
        return JarvisInboxItemDetail(summary: item, sha: sha, content: content)
    }
}

/// One Inbox list read: the notes that fit the app's checks and whether the server held back older ones.
public struct JarvisInboxPage: Equatable, Sendable {
    public let items: [JarvisInboxItem]
    public let truncated: Bool

    public init(items: [JarvisInboxItem], truncated: Bool) {
        self.items = items
        self.truncated = truncated
    }
}

private struct InboxItemsEnvelope: Decodable {
    let items: JarvisLossyArray<JarvisInboxItem>
    let truncated: Bool
}

private struct InboxItemDetailEnvelope: Decodable {
    let item: JarvisInboxItemDetail
}

private struct InboxItemUpdateEnvelope: Decodable {
    struct Payload: Decodable {
        let id: String
        let path: String
        let title: String
        let excerpt: String
        let scope: JarvisInboxScope?
        let date: String?
        let closed: Bool
        let createdAt: String?
        let lastNudgedAt: String?
        let lastFeedback: JarvisInboxFeedback?
        let lastFeedbackAt: String?
        let sha: String?
        let content: String?

        var summary: JarvisInboxItem {
            JarvisInboxItem(
                id: id,
                path: path,
                title: title,
                excerpt: excerpt,
                scope: scope,
                date: date,
                closed: closed,
                createdAt: createdAt,
                lastNudgedAt: lastNudgedAt,
                lastFeedback: lastFeedback,
                lastFeedbackAt: lastFeedbackAt
            )
        }
    }

    let item: Payload
}

private struct InboxCloseRequest: Encodable {
    let expectedSha: String
}

private struct InboxFeedbackRequest: Encodable {
    let rating: JarvisInboxFeedback
    let expectedSha: String
}

public struct VaultNotePage: Codable, Equatable, Sendable {
    public let notes: [VaultNoteSummary]
    public let limit: Int
    public let offset: Int
    public let hasMore: Bool
}

public struct VaultNoteTree: Codable, Equatable, Sendable {
    public let directories: [String]
    public let rootNoteCount: Int
    public let truncated: Bool
    public let updatedAt: String
}

public struct VaultNote: Codable, Equatable, Sendable, Identifiable {
    public let path: String
    public let content: String
    public let sha: String
    public let url: String
    /// UTF-8 bytes of `content`, from the note read.
    public let size: Int?
    /// From the Vault's history for this path. Nil when the server does not know it: show nothing, never a guess.
    public let createdAt: String?
    public let updatedAt: String?

    public init(path: String, content: String, sha: String, url: String, size: Int? = nil, createdAt: String? = nil,
                updatedAt: String? = nil) {
        self.path = path
        self.content = content
        self.sha = sha
        self.url = url
        self.size = size
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public var id: String { path }
}

/// One vault tag and how many notes carry it (`GET /notes/tags`, most used first).
public struct VaultNoteTag: Codable, Equatable, Sendable, Identifiable {
    public let name: String
    public let count: Int

    public init(name: String, count: Int) {
        self.name = name
        self.count = count
    }

    public var id: String { name.lowercased() }
}

public struct VaultNoteTagList: Codable, Equatable, Sendable {
    public let tags: [VaultNoteTag]
    public let truncated: Bool
}

public struct VaultNoteWrite: Codable, Equatable, Sendable {
    public let path: String
    public let commit: String
    public let url: String
}

public struct VaultFolderWrite: Codable, Equatable, Sendable {
    public let path: String
    public let commit: String
}

public enum VaultTaskState: String, Sendable {
    case open
    case done
    case all
}

public enum VaultTaskScope: String, Codable, Equatable, Sendable {
    case personal
    case work
}

public struct VaultTask: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let text: String
    public let done: Bool
    public let dueDate: String?
    public let dueTime: String?
    public let dueAt: String?
    public let priority: Priority
    public let path: String
    public let line: Int
    public let heading: String?
    public let version: String
    public let notes: String?
    public let timeZone: String?
    public let remindAtDue: Bool?
    private let savedScope: VaultTaskScope?

    private enum CodingKeys: String, CodingKey {
        case id, text, done, dueDate, dueTime, dueAt, priority, path, line, heading, version, notes, timeZone, remindAtDue
        case savedScope = "scope"
    }

    public init(
        id: String, text: String, done: Bool, dueDate: String?, dueTime: String?, dueAt: String?,
        priority: Priority, path: String, line: Int, heading: String?, version: String,
        notes: String? = nil, timeZone: String? = nil, remindAtDue: Bool? = nil, scope: VaultTaskScope? = nil
    ) {
        self.id = id; self.text = text; self.done = done
        self.dueDate = dueDate; self.dueTime = dueTime; self.dueAt = dueAt
        self.priority = priority; self.path = path; self.line = line
        self.heading = heading; self.version = version; self.notes = notes; self.timeZone = timeZone
        self.remindAtDue = remindAtDue
        self.savedScope = scope
    }

    public enum Priority: String, Codable, Equatable, Sendable {
        case high
        case medium
        case normal
    }

    public var scope: VaultTaskScope {
        if let savedScope { return savedScope }
        let root = path.split(separator: "/").first.map(String.init) ?? ""
        if root.caseInsensitiveCompare("Work") == .orderedSame { return .work }
        if root.caseInsensitiveCompare("Personal") == .orderedSame { return .personal }
        return heading?.range(of: #"^\s*work\b"#, options: [.regularExpression, .caseInsensitive]) == nil
            ? .personal : .work
    }
}

public struct VaultTaskList: Codable, Equatable, Sendable {
    public let items: [VaultTask]
    public let readAt: String
    public let today: String
    public let total: Int
    public let truncated: Bool
}

public struct VaultTaskWrite: Codable, Equatable, Sendable {
    /// The open occurrence a repeating task's completion wrote on the tapped line.
    public struct Occurrence: Codable, Equatable, Sendable {
        public let id: String
        public let line: Int
        public let done: Bool
    }

    public let scope: VaultTaskScope?
    public let id: String
    public let path: String
    public let line: Int
    public let done: Bool
    public let version: String
    public var text: String?
    public var nextTask: Occurrence?
}

public struct KnowledgeGraphNode: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let path: String
    public let title: String
    public let folder: String
    public let directory: String
    public let updatedAt: String
    public let degree: Int
    public let openTaskCount: Int?
}

public struct KnowledgeGraphEdge: Codable, Equatable, Sendable {
    public let source: String
    public let target: String
    public let type: Kind
    public let score: Double?

    public enum Kind: String, Codable, Equatable, Sendable {
        case link
        case similar
    }
}

public struct KnowledgeGraph: Codable, Equatable, Sendable {
    public let nodes: [KnowledgeGraphNode]
    public let edges: [KnowledgeGraphEdge]
    public let updatedAt: String
    public let openTaskNoteCount: Int?
    public let taskCountsPartial: Bool?
}

public struct KnowledgeSearchHit: Codable, Equatable, Sendable {
    public let nodeId: String
    public let score: Double
    public let snippet: String
}

public struct KnowledgeGraphSearch: Equatable, Sendable {
    public let graph: KnowledgeGraph
    public let hits: [KnowledgeSearchHit]
}

public enum JarvisNotesClientError: Error, Equatable, Sendable {
    case invalidRequest
    case invalidResponse
    case noteNotFound
    case noteConflict(currentSha: String?, content: String?)
    case inboxNotFound
    case inboxConflict
    case taskConflict
    case destinationExists
    case folderAlreadyExists
    case writeOutcomeUnknown
    /// The server refused this text (400), for example because part of it looks like a password or key. Nothing was
    /// written, and sending the same text again is refused again.
    case writeRefused
}

public struct VaultTaskGroups: Equatable, Sendable {
    public let overdue: [VaultTask]
    public let today: [VaultTask]
    public let upcoming: [VaultTask]
    public let noDate: [VaultTask]
}

public enum JarvisNotesLogic {
    public static let maximumNoteBytes = 256 * 1024

    public static func notePath(folder: String, title: String) -> String? {
        guard validFolder(folder), !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        let decomposed = title.precomposedStringWithCanonicalMapping
            .decomposedStringWithCanonicalMapping
        let slug = String(decomposed.unicodeScalars.filter {
            !CharacterSet.nonBaseCharacters.contains($0)
        }).lowercased()
            .split(whereSeparator: { !$0.isASCII || !$0.isLetter && !$0.isNumber })
            .joined(separator: "-")
        guard !slug.isEmpty else { return nil }
        let path = folder.isEmpty ? "\(slug).md" : "\(folder)/\(slug).md"
        return validNotePath(path) ? path : nil
    }

    public static func validNotePath(_ path: String) -> Bool {
        path.utf16.count <= 180 && path == path.precomposedStringWithCanonicalMapping &&
            path.lowercased().hasSuffix(".md") && validVaultPath(path)
    }

    public static func validFolder(_ folder: String) -> Bool {
        folder.isEmpty || (folder.utf16.count <= 180 && folder == folder.precomposedStringWithCanonicalMapping &&
            validVaultPath(folder))
    }

    public static func validNoteText(_ content: String) -> Bool {
        !content.unicodeScalars.contains(where: { $0.value == 0 }) &&
            content.utf8.count <= maximumNoteBytes
    }

    public static func connectedIDs(in graph: KnowledgeGraph, to nodeID: String) -> Set<String> {
        Set(graph.edges.flatMap { edge -> [String] in
            if edge.source == nodeID { return [edge.target] }
            if edge.target == nodeID { return [edge.source] }
            return []
        })
    }

    public static func taskGroups(_ tasks: [VaultTask], today: String) -> VaultTaskGroups {
        func ordered(_ items: [VaultTask]) -> [VaultTask] {
            items.sorted {
                ($0.dueDate ?? "") != ($1.dueDate ?? "")
                    ? ($0.dueDate ?? "") < ($1.dueDate ?? "")
                    : ($0.dueTime ?? "") != ($1.dueTime ?? "")
                    ? ($0.dueTime ?? "") < ($1.dueTime ?? "")
                    : $0.path != $1.path ? $0.path < $1.path : $0.line < $1.line
            }
        }
        let open = tasks.filter { !$0.done }
        return VaultTaskGroups(
            overdue: ordered(open.filter { ($0.dueDate ?? "") < today && $0.dueDate != nil }),
            today: ordered(open.filter { $0.dueDate == today }),
            upcoming: ordered(open.filter { ($0.dueDate ?? "") > today }),
            noDate: ordered(open.filter { $0.dueDate == nil })
        )
    }

    private static func validVaultPath(_ path: String) -> Bool {
        guard !path.isEmpty, !path.hasPrefix("/"),
              !path.contains("\\"),
              !path.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
              !path.contains("?"), !path.contains("#"), !path.contains("%") else { return false }
        return path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy {
            !$0.isEmpty && $0 != "." && $0 != ".." && !$0.hasPrefix(".")
        }
    }
}

/// Typed client for the shared web vault, task and knowledge routes.
public final class JarvisNotesClient: Sendable {
    private let client: JarvisClient

    public init(client: JarvisClient) {
        self.client = client
    }

    /// Today's calendar, read through the same authenticated backend client.
    public var calendarSource: JarvisBackendCalendarSource { JarvisBackendCalendarSource(client: client) }

    public func preferences(validator: String?) async throws -> JarvisFetchResult<JarvisNotesPreferences> {
        try await client.conditionalGet(path: ["notes", "preferences"], validator: validator) {
            try JSONDecoder().decode(JarvisNotesPreferences.self, from: $0.body)
        }
    }

    public func updatePreferences(clientId: UUID, sequence: Int, change: NotePreferenceChange) async throws -> JarvisNotesPreferences {
        struct Write: Encodable {
            let clientId: String
            let sequence: Int
            let operations: [NotePreferenceChange]
        }
        let body = try JSONEncoder().encode(Write(clientId: clientId.uuidString.lowercased(), sequence: sequence, operations: [change]))
        let response = try await request(method: .patch, path: ["notes", "preferences"], body: body, idempotent: true)
        let result = try JSONDecoder().decode(JarvisNotesPreferences.self, from: response.body)
        guard result.appliedSequence == sequence else { throw JarvisNotesClientError.invalidResponse }
        return result
    }

    public func folderTree() async throws -> VaultNoteTree {
        let response = try await request(method: .get, path: ["notes", "tree"], idempotent: true)
        return try Self.parseTree(response.body)
    }

    /// Conditional read for the repository layer.
    public func fetchFolderTree(validator: String?) async throws -> JarvisFetchResult<VaultNoteTree> {
        try await client.conditionalGet(path: ["notes", "tree"], validator: validator) {
            try Self.parseTree($0.body)
        }
    }

    /// `includeClosed` adds the closed notes (under `Inbox/Closed/`) to the open ones; each carries `closed: true`.
    public func inboxItems(scope: JarvisInboxScope? = nil, includeClosed: Bool = false) async throws -> [JarvisInboxItem] {
        try await inboxPage(scope: scope, includeClosed: includeClosed).items
    }

    /// The same read with the server's `truncated` flag. With `includeClosed` the open notes come first and share
    /// the page limit, so a truncated page can hold no closed note at all.
    public func inboxPage(scope: JarvisInboxScope? = nil, includeClosed: Bool = false) async throws -> JarvisInboxPage {
        let response = try await request(
            method: .get,
            path: ["inbox", "items"],
            query: [
                URLQueryItem(name: "limit", value: "200"),
                URLQueryItem(name: "scope", value: scope?.rawValue),
                URLQueryItem(name: "includeClosed", value: includeClosed ? "true" : nil),
            ].filter { $0.value != nil },
            idempotent: true
        )
        guard response.body.count <= 512 * 1024,
              let envelope = try? JSONDecoder().decode(InboxItemsEnvelope.self, from: response.body) else {
            throw JarvisNotesClientError.invalidResponse
        }
        // One note that does not fit the app's checks is left out; it does not hide the rest of the Inbox.
        let valid = envelope.items.elements.filter(\.isValid)
        // Items beyond the limit are cut here, and that is said the same way as a cut the server made.
        return JarvisInboxPage(items: Array(valid.prefix(200)), truncated: envelope.truncated || valid.count > 200)
    }

    public func inboxItem(id: String) async throws -> JarvisInboxItemDetail {
        guard JarvisInboxItem.validID(id) else { throw JarvisNotesClientError.invalidRequest }
        let response = try await request(
            method: .get,
            path: ["inbox", "items", id],
            idempotent: true,
            additionalSuccessStatuses: [404]
        )
        if response.statusCode == 404 { throw JarvisNotesClientError.inboxNotFound }
        guard response.body.count <= JarvisNotesLogic.maximumNoteBytes + 32 * 1024,
              let envelope = try? JSONDecoder().decode(InboxItemDetailEnvelope.self, from: response.body),
              envelope.item.isValid,
              envelope.item.id == id else {
            throw JarvisNotesClientError.invalidResponse
        }
        return envelope.item
    }

    public func closeInboxItem(id: String, expectedSha: String) async throws -> JarvisInboxItemUpdate {
        guard JarvisInboxItem.validID(id), JarvisInboxItem.validSha(expectedSha) else {
            throw JarvisNotesClientError.invalidRequest
        }
        do {
            let response = try await request(
                method: .post,
                path: ["inbox", "items", id, "close"],
                body: try JSONEncoder().encode(InboxCloseRequest(expectedSha: expectedSha)),
                idempotent: false,
                additionalSuccessStatuses: [404, 409]
            )
            if response.statusCode == 404 { throw JarvisNotesClientError.inboxNotFound }
            if response.statusCode == 409 { throw JarvisNotesClientError.inboxConflict }
            let update = try Self.parseInboxUpdate(response.body, expectedID: id)
            guard update.item.closed else { throw JarvisNotesClientError.invalidResponse }
            return update
        } catch JarvisClientError.serviceUnavailable {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.networkFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.timedOut {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.responseDecodingFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        }
    }

    public func sendInboxFeedback(
        id: String,
        rating: JarvisInboxFeedback,
        expectedSha: String
    ) async throws -> JarvisInboxItemUpdate {
        guard JarvisInboxItem.validID(id), JarvisInboxItem.validSha(expectedSha) else {
            throw JarvisNotesClientError.invalidRequest
        }
        do {
            let response = try await request(
                method: .post,
                path: ["inbox", "items", id, "feedback"],
                body: try JSONEncoder().encode(InboxFeedbackRequest(rating: rating, expectedSha: expectedSha)),
                idempotent: false,
                additionalSuccessStatuses: [404, 409]
            )
            if response.statusCode == 404 { throw JarvisNotesClientError.inboxNotFound }
            if response.statusCode == 409 { throw JarvisNotesClientError.inboxConflict }
            return try Self.parseInboxUpdate(response.body, expectedID: id)
        } catch JarvisClientError.serviceUnavailable {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.networkFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.timedOut {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.responseDecodingFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        }
    }

    private static func parseInboxUpdate(_ body: Data, expectedID: String) throws -> JarvisInboxItemUpdate {
        guard body.count <= JarvisNotesLogic.maximumNoteBytes + 32 * 1024,
              let envelope = try? JSONDecoder().decode(InboxItemUpdateEnvelope.self, from: body) else {
            throw JarvisNotesClientError.invalidResponse
        }
        let summary = envelope.item.summary
        guard summary.isValid, summary.id == expectedID,
              (envelope.item.sha.map(JarvisInboxItem.validSha) ?? true),
              (envelope.item.content.map(JarvisNotesLogic.validNoteText) ?? true) else {
            throw JarvisNotesClientError.invalidResponse
        }
        return JarvisInboxItemUpdate(item: summary, sha: envelope.item.sha, content: envelope.item.content)
    }

    private static func parseTree(_ body: Data) throws -> VaultNoteTree {
        guard body.count <= 1024 * 1024,
              let decoded = try? JSONDecoder().decode(VaultNoteTree.self, from: body),
              decoded.directories.count <= 10_000,
              decoded.rootNoteCount >= 0, decoded.rootNoteCount <= 10_000,
              JarvisNotesLogic.isISODateTime(decoded.updatedAt) else {
            throw JarvisNotesClientError.invalidResponse
        }
        // One odd folder name must not hide the whole tree, so unusable entries are dropped, not fatal.
        var seen = Set<String>()
        let directories = decoded.directories.filter { JarvisNotesLogic.validFolder($0) && seen.insert($0).inserted }
        let tree = VaultNoteTree(
            directories: directories, rootNoteCount: decoded.rootNoteCount,
            truncated: decoded.truncated, updatedAt: decoded.updatedAt
        )
        return tree
    }

    public func notes(
        directory: String? = nil,
        query: String? = nil,
        folder: String? = nil,
        offset: Int = 0,
        recentFirst: Bool = false,
        tag: String? = nil
    ) async throws -> VaultNotePage {
        var items = try Self.noteQuery(directory: directory, query: query, folder: folder, offset: offset, recentFirst: recentFirst)
        if let tag {
            let name = tag.hasPrefix("#") ? String(tag.dropFirst()) : tag
            guard !name.isEmpty, name.count <= 100 else { throw JarvisNotesClientError.invalidRequest }
            items.append(URLQueryItem(name: "tag", value: name))
        }
        let response = try await client.performAuthenticatedRequest(
            method: .get, path: ["notes"], queryItems: items, headers: ["Cache-Control": "no-cache"], idempotent: true
        )
        return try Self.parseNotePage(response.body, directory: directory, offset: offset)
    }

    /// Keeps the last rendered page for fast open, but always fetches the current first page without a validator.
    public func directoryRepository(cache: JarvisCache, directory: String) -> JarvisRepository<VaultNotePage> {
        JarvisRepository(cache: cache, kind: .notes, scope: "dir:\(directory)") { _ in
            .modified(try await self.notes(directory: directory, recentFirst: true), validator: nil)
        }
    }

    /// Conditional read of the first page of a folder for the repository layer.
    public func fetchNotes(
        directory: String? = nil,
        folder: String? = nil,
        recentFirst: Bool = false,
        validator: String?
    ) async throws -> JarvisFetchResult<VaultNotePage> {
        let items = try Self.noteQuery(directory: directory, query: nil, folder: folder, offset: 0, recentFirst: recentFirst)
        return try await client.conditionalGet(path: ["notes"], queryItems: items, validator: validator) {
            try Self.parseNotePage($0.body, directory: directory, offset: 0)
        }
    }

    private static func noteQuery(
        directory: String?, query: String?, folder: String?, offset: Int, recentFirst: Bool
    ) throws -> [URLQueryItem] {
        guard (directory.map(JarvisNotesLogic.validFolder) ?? true),
              (folder.map(JarvisNotesLogic.validFolder) ?? true),
              (query?.utf16.count ?? 0) <= 500,
              (0...10_000).contains(offset) else {
            throw JarvisNotesClientError.invalidRequest
        }
        var items = [URLQueryItem(name: "limit", value: "50"), URLQueryItem(name: "offset", value: String(offset))]
        if let directory { items.append(URLQueryItem(name: "directory", value: directory)) }
        if let folder { items.append(URLQueryItem(name: "folder", value: folder)) }
        if recentFirst { items.append(URLQueryItem(name: "sort", value: "updated")) }
        if let query, !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(URLQueryItem(name: "query", value: query))
        }
        return items
    }

    private static func parseNotePage(_ body: Data, directory: String?, offset: Int) throws -> VaultNotePage {
        guard body.count <= 4 * 1024 * 1024,
              let decoded = try? JSONDecoder().decode(VaultNotePage.self, from: body),
              decoded.notes.count <= 50, decoded.limit == 50, decoded.offset == offset else {
            throw JarvisNotesClientError.invalidResponse
        }
        // The Notes page used to fail as a whole when a single note had an unusable path or date. The remaining
        // notes are still valid, so skip the odd ones and keep the page.
        let valid = validSummaries(decoded.notes)
        return VaultNotePage(
            notes: directory.map { expected in valid.filter { $0.directory == expected } } ?? valid,
            limit: decoded.limit, offset: decoded.offset, hasMore: decoded.hasMore
        )
    }

    /// Resolves pins by exact path, independently of the folder pages and the bounded graph.
    public func noteSummaries(paths: [String]) async throws -> [VaultNoteSummary] {
        struct Summaries: Decodable { let notes: [VaultNoteSummary] }
        guard paths.allSatisfy(JarvisNotesLogic.validNotePath) else { throw JarvisNotesClientError.invalidRequest }
        var seen = Set<String>()
        let unique = paths.filter { seen.insert($0).inserted }
        var summaries: [VaultNoteSummary] = []
        for start in stride(from: 0, to: unique.count, by: 50) {
            try Task.checkCancellation()
            let batch = Array(unique.dropFirst(start).prefix(50))
            let response = try await request(
                method: .post, path: ["notes", "summaries"], body: JSONEncoder().encode(["paths": batch]), idempotent: true
            )
            guard response.body.count <= 1024 * 1024,
                  let decoded = try? JSONDecoder().decode(Summaries.self, from: response.body),
                  decoded.notes.count <= batch.count else { throw JarvisNotesClientError.invalidResponse }
            let paths = Set(batch)
            summaries += Self.validSummaries(decoded.notes).filter { paths.contains($0.path) }
        }
        return summaries
    }

    private static func validSummaries(_ notes: [VaultNoteSummary]) -> [VaultNoteSummary] {
        var seen = Set<String>()
        return notes.filter {
            JarvisNotesLogic.validNotePath($0.path) && !$0.title.isEmpty &&
                $0.title.utf16.count <= 200 && $0.folder == Self.topFolder($0.path) &&
                $0.directory == Self.directory($0.path) && JarvisNotesLogic.isISODateTime($0.updatedAt) &&
                seen.insert($0.path).inserted
        }
    }

    /// The vault's tags with how many notes carry each. Throws `JarvisClientError.serviceUnavailable` while the index
    /// is not ready.
    public func tags() async throws -> VaultNoteTagList {
        let response = try await request(method: .get, path: ["notes", "tags"], idempotent: true)
        guard response.body.count <= 1024 * 1024,
              let list = try? JSONDecoder().decode(VaultNoteTagList.self, from: response.body),
              list.tags.allSatisfy({ !$0.name.isEmpty && $0.count > 0 }) else {
            throw JarvisNotesClientError.invalidResponse
        }
        return list
    }

    public func readNote(path: String) async throws -> VaultNote {
        guard JarvisNotesLogic.validNotePath(path) else { throw JarvisNotesClientError.invalidRequest }
        let response: HTTPResponse
        do {
            response = try await request(
                method: .get,
                path: ["notes", "note"],
                query: [URLQueryItem(name: "path", value: path)],
                idempotent: true
            )
        } catch JarvisClientError.httpStatus(404) {
            throw JarvisNotesClientError.noteNotFound
        }
        guard response.body.count <= JarvisNotesLogic.maximumNoteBytes + 1024,
              let note = try? JSONDecoder().decode(VaultNote.self, from: response.body),
              note.path == path, JarvisNotesLogic.validNoteText(note.content),
              Self.validGitSHA(note.sha), Self.validGitHubURL(note.url) else {
            throw JarvisNotesClientError.invalidResponse
        }
        return note
    }

    public func createNote(path: String, content: String) async throws -> VaultNoteWrite {
        try await writeNote(path: path, content: content, sha: nil)
    }

    public func saveNote(path: String, content: String, sha: String, destination: String? = nil) async throws -> VaultNoteWrite {
        guard Self.validGitSHA(sha) else { throw JarvisNotesClientError.invalidRequest }
        return try await writeNote(path: path, content: content, sha: sha, destination: destination)
    }

    public func deleteNote(path: String, sha: String) async throws {
        guard JarvisNotesLogic.validNotePath(path), Self.validGitSHA(sha) else {
            throw JarvisNotesClientError.invalidRequest
        }
        do {
            let response = try await request(
                method: .delete, path: ["notes", "note"],
                body: try JSONEncoder().encode(["path": path, "sha": sha]),
                idempotent: false, additionalSuccessStatuses: [409]
            )
            if response.statusCode == 409 {
                throw JarvisNotesClientError.noteConflict(currentSha: nil, content: nil)
            }
            guard response.statusCode == 204 else { throw JarvisNotesClientError.writeOutcomeUnknown }
        } catch JarvisClientError.httpStatus(404) {
            throw JarvisNotesClientError.noteNotFound
        } catch JarvisClientError.serviceUnavailable {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.networkFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.timedOut {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.responseDecodingFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        }
    }

    public func createFolder(path: String) async throws -> VaultFolderWrite {
        guard !path.isEmpty, path.utf16.count <= 171, JarvisNotesLogic.validFolder(path) else {
            throw JarvisNotesClientError.invalidRequest
        }
        do {
            let response = try await request(method: .post, path: ["notes", "folders"],
                body: try JSONEncoder().encode(["path": path]), idempotent: false, additionalSuccessStatuses: [409])
            if response.statusCode == 409 { throw JarvisNotesClientError.folderAlreadyExists }
            guard response.body.count <= 4096,
                  let write = try? JSONDecoder().decode(VaultFolderWrite.self, from: response.body),
                  write.path == path, Self.validGitSHA(write.commit) else {
                throw JarvisNotesClientError.writeOutcomeUnknown
            }
            return write
        } catch JarvisClientError.serviceUnavailable {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.networkFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.timedOut {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.responseDecodingFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        }
    }

    /// The owner's manual folder order. Display metadata stored by the backend; no vault file is touched.
    public func folderOrder() async throws -> JarvisFolderOrder {
        let response = try await request(method: .get, path: ["notes", "folder-order"], idempotent: true)
        guard response.body.count <= 512 * 1024,
              let decoded = try? JSONDecoder().decode(JarvisFolderOrderResponse.self, from: response.body),
              decoded.orders.count <= 10_000 else {
            throw JarvisNotesClientError.invalidResponse
        }
        var order = JarvisFolderOrder()
        for entry in decoded.orders {
            guard order.byParent[entry.parent] == nil, JarvisFolderOrder.isValid(entry.folders, in: entry.parent) else {
                throw JarvisNotesClientError.invalidResponse
            }
            order.set(entry.folders, in: entry.parent)
        }
        return order
    }

    /// Replaces the order of one parent's child folders. `folders` must be all the children the owner now sees.
    public func setFolderOrder(parent: String, folders: [String]) async throws {
        guard JarvisFolderOrder.isValid(folders, in: parent) else { throw JarvisNotesClientError.invalidRequest }
        let response = try await request(
            method: .put, path: ["notes", "folder-order"],
            body: try JSONEncoder().encode(JarvisFolderOrderRequest(parent: parent, folders: folders)), idempotent: true
        )
        guard let saved = try? JSONDecoder().decode(JarvisFolderOrderResponse.Entry.self, from: response.body),
              saved.parent == parent, saved.folders == folders else {
            throw JarvisNotesClientError.invalidResponse
        }
    }

    public func tasks(query: String? = nil, state: VaultTaskState = .open) async throws -> VaultTaskList {
        guard (query?.utf16.count ?? 0) <= 200 else { throw JarvisNotesClientError.invalidRequest }
        var items = [URLQueryItem(name: "state", value: state.rawValue)]
        if let query, !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(URLQueryItem(name: "q", value: query))
        }
        let response = try await request(method: .get, path: ["vault", "tasks"], query: items, idempotent: true)
        return try Self.parseTasks(response.body)
    }

    /// Conditional read of the open tasks for the repository layer.
    public func fetchOpenTasks(validator: String?) async throws -> JarvisFetchResult<VaultTaskList> {
        try await client.conditionalGet(
            path: ["vault", "tasks"],
            queryItems: [URLQueryItem(name: "state", value: VaultTaskState.open.rawValue)],
            validator: validator
        ) { try Self.parseTasks($0.body) }
    }

    private static func parseTasks(_ body: Data) throws -> VaultTaskList {
        guard body.count <= 4 * 1024 * 1024,
              let list = try? JSONDecoder().decode(VaultTaskList.self, from: body),
              list.items.count <= 500, list.total >= list.items.count, list.total >= 0,
              Self.validDate(list.today), JarvisNotesLogic.isISODateTime(list.readAt),
              list.items.allSatisfy(Self.validTask) else {
            throw JarvisNotesClientError.invalidResponse
        }
        return list
    }

    public func setTaskDone(_ task: VaultTask, done: Bool) async throws -> VaultTaskWrite {
        guard Self.validTask(task) else { throw JarvisNotesClientError.invalidRequest }
        let body = TaskCompleteRequest(
            path: task.path, line: task.line, text: task.text, version: task.version, done: done
        )
        do {
            let response = try await request(
                method: .patch,
                path: ["vault", "tasks"],
                body: try JSONEncoder().encode(body),
                idempotent: false,
                additionalSuccessStatuses: [409]
            )
            if response.statusCode == 409 { throw JarvisNotesClientError.taskConflict }
            return try decodeTaskWrite(response.body)
        } catch JarvisClientError.serviceUnavailable {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.networkFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.timedOut {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.responseDecodingFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        }
    }

    /// Removes exactly this task line from its note. A changed line is a conflict; an unclear outcome is never retried.
    public func deleteTask(_ task: VaultTask) async throws {
        guard Self.validTask(task) else { throw JarvisNotesClientError.invalidRequest }
        let body = TaskDeleteRequest(path: task.path, line: task.line, text: task.text, version: task.version)
        do {
            let response = try await request(
                method: .delete,
                path: ["vault", "tasks"],
                body: try JSONEncoder().encode(body),
                idempotent: false,
                additionalSuccessStatuses: [409]
            )
            if response.statusCode == 409 { throw JarvisNotesClientError.taskConflict }
            guard response.statusCode == 204 else { throw JarvisNotesClientError.writeOutcomeUnknown }
        } catch JarvisClientError.serviceUnavailable {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.networkFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.timedOut {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.responseDecodingFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        }
    }

    public func editTask(
        _ task: VaultTask,
        text: String,
        due: String?,
        time: String?,
        priority: VaultTask.Priority,
        scope: VaultTaskScope? = nil
    ) async throws -> VaultTaskWrite {
        let cleanText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.validTask(task),
              (1...400).contains(cleanText.unicodeScalars.count),
              (due.map(Self.validDate) ?? true),
              (time.map(Self.validTime) ?? true),
              time == nil || due != nil else {
            throw JarvisNotesClientError.invalidRequest
        }
        let body = TaskEditRequest(
            path: task.path, line: task.line, text: task.text, version: task.version,
            newText: cleanText, due: due, time: time, priority: priority, scope: scope
        )
        do {
            let response = try await request(
                method: .put,
                path: ["vault", "tasks"],
                body: try JSONEncoder().encode(body),
                idempotent: false,
                additionalSuccessStatuses: [409]
            )
            if response.statusCode == 409 { throw JarvisNotesClientError.taskConflict }
            let write = try decodeTaskWrite(response.body)
            guard write.id == task.id, write.path == task.path, write.line == task.line,
                  scope == nil || write.scope == scope else { throw JarvisNotesClientError.writeOutcomeUnknown }
            return write
        } catch JarvisClientError.serviceUnavailable {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.networkFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.timedOut {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.responseDecodingFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        }
    }

    public func createTask(
        text: String,
        scope: VaultTaskScope,
        due: String? = nil,
        time: String? = nil,
        priority: VaultTask.Priority? = nil
    ) async throws -> VaultTaskWrite {
        let cleanText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (2...400).contains(cleanText.unicodeScalars.count),
              (due.map(Self.validDate) ?? true),
              (time.map(Self.validTime) ?? true),
              time == nil || due != nil else {
            throw JarvisNotesClientError.invalidRequest
        }
        let body = TaskCreateRequest(text: cleanText, scope: scope, due: due, time: time, priority: priority)
        do {
            let response = try await request(
                method: .post,
                path: ["vault", "tasks"],
                body: try JSONEncoder().encode(body),
                idempotent: false,
                additionalSuccessStatuses: [409]
            )
            if response.statusCode == 409 { throw JarvisNotesClientError.taskConflict }
            return try decodeTaskWrite(response.body)
        } catch JarvisClientError.serviceUnavailable {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.networkFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.timedOut {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.responseDecodingFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        }
    }

    public func graph() async throws -> KnowledgeGraph {
        let response = try await request(method: .get, path: ["knowledge", "graph"], idempotent: true)
        guard response.body.count <= 8 * 1024 * 1024,
              let graph = try? JSONDecoder().decode(KnowledgeGraph.self, from: response.body),
              Self.validGraph(graph) else {
            throw JarvisNotesClientError.invalidResponse
        }
        return graph
    }

    public func searchGraph(_ query: String) async throws -> KnowledgeGraphSearch {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf16.count <= 200 else {
            throw JarvisNotesClientError.invalidRequest
        }
        let graph = try await self.graph()
        let response = try await request(
            method: .get,
            path: ["knowledge", "search"],
            query: [URLQueryItem(name: "q", value: trimmed)],
            idempotent: true
        )
        guard response.body.count <= 1024 * 1024,
              let result = try? JSONDecoder().decode(KnowledgeSearchResponse.self, from: response.body),
              result.hits.count <= 200,
              result.hits.allSatisfy({
                  Self.validFingerprint($0.nodeId) && $0.score.isFinite && (-1...1).contains($0.score) &&
                      $0.snippet.utf16.count <= 500
              }) else {
            throw JarvisNotesClientError.invalidResponse
        }
        let nodeIDs = Set(graph.nodes.map(\.id))
        return KnowledgeGraphSearch(graph: graph, hits: result.hits.filter { nodeIDs.contains($0.nodeId) })
    }

    private func writeNote(path: String, content: String, sha: String?, destination: String? = nil) async throws -> VaultNoteWrite {
        guard JarvisNotesLogic.validNotePath(path), !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              JarvisNotesLogic.validNoteText(content) else {
            throw JarvisNotesClientError.invalidRequest
        }
        guard destination.map(JarvisNotesLogic.validNotePath) ?? true else { throw JarvisNotesClientError.invalidRequest }
        let body = NoteWriteRequest(path: path, content: content, sha: sha, destination: destination)
        do {
            let response = try await request(
                method: sha == nil ? .post : .put,
                path: sha == nil ? ["notes"] : ["notes", "note"],
                body: try JSONEncoder().encode(body),
                idempotent: false,
                additionalSuccessStatuses: [409]
            )
            if response.statusCode == 409 {
                throw conflict(from: response.body)
            }
            guard response.body.count <= 1024 * 1024,
                  let write = try? JSONDecoder().decode(VaultNoteWrite.self, from: response.body),
                  write.path == (destination ?? path), Self.validGitSHA(write.commit), Self.validGitHubURL(write.url) else {
                throw JarvisNotesClientError.writeOutcomeUnknown
            }
            return write
        } catch JarvisClientError.httpStatus(400) {
            throw JarvisNotesClientError.writeRefused
        } catch JarvisClientError.httpStatus(422) {
            throw JarvisNotesClientError.destinationExists
        } catch JarvisClientError.httpStatus(404) {
            throw JarvisNotesClientError.noteNotFound
        } catch JarvisClientError.serviceUnavailable {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.networkFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.timedOut {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisClientError.responseDecodingFailure {
            throw JarvisNotesClientError.writeOutcomeUnknown
        } catch JarvisNotesClientError.invalidResponse {
            throw JarvisNotesClientError.writeOutcomeUnknown
        }
    }

    private func request(
        method: HTTPMethod,
        path: [String],
        query: [URLQueryItem] = [],
        body: Data? = nil,
        idempotent: Bool,
        additionalSuccessStatuses: Set<Int> = []
    ) async throws -> HTTPResponse {
        try await client.performAuthenticatedRequest(
            method: method,
            path: path,
            queryItems: query,
            body: body,
            idempotent: idempotent,
            additionalSuccessStatuses: additionalSuccessStatuses
        )
    }

    private func decodeTaskWrite(_ data: Data) throws -> VaultTaskWrite {
        guard data.count <= 1024 * 1024,
              let result = try? JSONDecoder().decode(VaultTaskWrite.self, from: data),
              Self.validFingerprint(result.id), Self.validFingerprint(result.version),
              JarvisNotesLogic.validFolder(result.path),
              (1...1_000_000).contains(result.line) else {
            throw JarvisNotesClientError.writeOutcomeUnknown
        }
        return result
    }

    private func conflict(from data: Data) -> JarvisNotesClientError {
        guard data.count <= JarvisNotesLogic.maximumNoteBytes + 1024,
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              object.keys.sorted() == ["content", "currentSha", "error"],
              let response = try? JSONDecoder().decode(NoteConflictResponse.self, from: data),
              (response.currentSha == nil && response.content == nil) ||
                (response.currentSha.map(Self.validGitSHA) == true &&
                    response.content.map(JarvisNotesLogic.validNoteText) == true) else {
            return .invalidResponse
        }
        return .noteConflict(currentSha: response.currentSha, content: response.content)
    }

    private static func validTask(_ task: VaultTask) -> Bool {
        Self.validFingerprint(task.id) && Self.validFingerprint(task.version) &&
            task.text.unicodeScalars.count <= 400 && JarvisNotesLogic.validFolder(task.path) &&
            (1...1_000_000).contains(task.line) &&
            (task.dueDate.map(validDate) ?? true) &&
            (task.dueTime.map(validTime) ?? true) &&
            (task.dueAt.map(JarvisNotesLogic.isISODateTime) ?? true) &&
            (task.notes.map { $0.unicodeScalars.count <= 2_000 } ?? true) &&
            (task.timeZone.map { $0.utf8.count <= 100 && TimeZone(identifier: $0) != nil } ?? true)
    }

    private static func validGraph(_ graph: KnowledgeGraph) -> Bool {
        guard graph.nodes.count <= 4_000, graph.edges.count <= 20_000,
              JarvisNotesLogic.isISODateTime(graph.updatedAt),
              (graph.openTaskNoteCount.map { (0...4_000).contains($0) } ?? true) else { return false }
        let ids = Set(graph.nodes.map(\.id))
        guard ids.count == graph.nodes.count else { return false }
        return graph.nodes.allSatisfy {
            validFingerprint($0.id) && JarvisNotesLogic.validNotePath($0.path) &&
                !$0.title.isEmpty && $0.title.utf16.count <= 200 &&
                JarvisNotesLogic.validFolder($0.folder) && JarvisNotesLogic.validFolder($0.directory) &&
                JarvisNotesLogic.isISODateTime($0.updatedAt) && (0...40_000).contains($0.degree) &&
                ($0.openTaskCount.map { $0 >= 0 } ?? true)
        } && graph.edges.allSatisfy {
            $0.source != $0.target && ids.contains($0.source) && ids.contains($0.target) &&
                ($0.score.map { $0.isFinite && (-1...1).contains($0) } ?? true)
        }
    }

    private static func validGitSHA(_ value: String) -> Bool {
        value.range(of: #"^[a-f0-9]{40}$"#, options: .regularExpression) != nil
    }

    private static func validFingerprint(_ value: String) -> Bool {
        value.range(of: #"^[a-f0-9]{64}$"#, options: .regularExpression) != nil
    }

    private static func validGitHubURL(_ value: String) -> Bool {
        guard let url = URL(string: value) else { return false }
        return url.scheme == "https" && url.host == "github.com" && url.user == nil && url.password == nil
    }

    private static func validDate(_ value: String) -> Bool {
        guard value.range(of: #"^\d{4}-\d{2}-\d{2}$"#, options: .regularExpression) != nil else { return false }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "yyyy-MM-dd"
        formatter.isLenient = false
        return formatter.date(from: value) != nil
    }

    private static func validTime(_ value: String) -> Bool {
        value.range(of: #"^([01]\d|2[0-3]):[0-5]\d$"#, options: .regularExpression) != nil
    }

    private static func topFolder(_ path: String) -> String {
        path.contains("/") ? path.split(separator: "/").first.map(String.init) ?? "" : ""
    }

    private static func directory(_ path: String) -> String {
        guard let separator = path.lastIndex(of: "/") else { return "" }
        return String(path[..<separator])
    }

}

private struct NoteWriteRequest: Encodable {
    let path: String
    let content: String
    let sha: String?
    let destination: String?
}

private struct NoteConflictResponse: Decodable {
    let currentSha: String?
    let content: String?
}

private struct TaskCompleteRequest: Encodable {
    let path: String
    let line: Int
    let text: String
    let version: String
    let done: Bool
}

private struct TaskDeleteRequest: Encodable {
    let path: String
    let line: Int
    let text: String
    let version: String
}

private struct TaskEditRequest: Encodable {
    let path: String
    let line: Int
    let text: String
    let version: String
    let newText: String
    let due: String?
    let time: String?
    let priority: VaultTask.Priority
    let scope: VaultTaskScope?

    private enum CodingKeys: String, CodingKey {
        case path, line, text, version, newText, due, time, priority, scope
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(path, forKey: .path)
        try container.encode(line, forKey: .line)
        try container.encode(text, forKey: .text)
        try container.encode(version, forKey: .version)
        try container.encode(newText, forKey: .newText)
        try container.encode(due, forKey: .due)
        try container.encode(time, forKey: .time)
        try container.encode(priority, forKey: .priority)
        try container.encodeIfPresent(scope, forKey: .scope)
    }
}

private struct TaskCreateRequest: Encodable {
    let text: String
    let scope: VaultTaskScope
    let due: String?
    let time: String?
    let priority: VaultTask.Priority?
}

private struct KnowledgeSearchResponse: Decodable {
    let hits: [KnowledgeSearchHit]
}

private extension JarvisNotesLogic {
    static func isISODateTime(_ value: String) -> Bool {
        let formatter = ISO8601DateFormatter()
        if formatter.date(from: value) != nil { return true }
        formatter.formatOptions.insert(.withFractionalSeconds)
        return formatter.date(from: value) != nil
    }
}

/// A file stored next to a note (`GET /notes/attachments`).
public struct VaultNoteAttachment: Codable, Equatable, Sendable, Identifiable {
    public let name: String
    public let path: String
    public let size: Int?
    public let sha: String
    public let contentType: String

    public var id: String { path }
    public var isImage: Bool { contentType.hasPrefix("image/") }
}

/// The answer to an upload: the stored file and the embed to write into the note. `commit` is nil when the same bytes
/// were already in the folder, so a retried upload never stores a second copy.
public struct VaultNoteAttachmentUpload: Codable, Equatable, Sendable {
    public let name: String
    public let path: String
    public let size: Int?
    public let sha: String
    public let contentType: String
    public let commit: String?
    public let embed: String
}

/// Why an attachment was not stored or opened. `refused` carries the server's own sentence (too large, not an image or
/// PDF, 20 files already in the folder, two files with that name); `unknown` means the upload may have landed, and
/// sending the same file again is safe.
public enum JarvisNoteAttachmentError: Error, Equatable, Sendable {
    case refused(String)
    case unknown
}

public enum JarvisNoteAttachmentRules {
    /// The server's upload limit; photos are scaled before this.
    public static let maximumUploadBytes = 5 * 1024 * 1024

    /// The targets of `![[file]]` and `![](file)` embeds in a note that point at an image or PDF, in order, once each.
    public static func embeddedFiles(in content: String) -> [String] {
        let pattern = #"!\[\[([^\]\|#]+)(?:[#\|][^\]]*)?\]\]|!\[[^\]]*\]\(([^)\s]+)\)"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return [] }
        let text = content as NSString
        var seen = Set<String>()
        return regex.matches(in: content, range: NSRange(location: 0, length: text.length)).compactMap { match in
            let range = match.range(at: 1).location != NSNotFound ? match.range(at: 1) : match.range(at: 2)
            let raw = text.substring(with: range).trimmingCharacters(in: .whitespaces)
            let target = raw.removingPercentEncoding ?? raw
            let ext = (target as NSString).pathExtension.lowercased()
            guard ["png", "jpg", "jpeg", "gif", "webp", "pdf"].contains(ext), !target.contains("://"),
                  seen.insert(target).inserted else { return nil }
            return target
        }
    }

    /// The file a line shows when the line holds nothing but one picture embed, with or without a list marker before it:
    /// `![[Photo.jpg]]`, `- ![[Photo.jpg|300]]` or `![](Photo.png)`. Any other line, a PDF and a link to the web give nil.
    public static func pictureTarget(line: String) -> String? {
        let pattern = #"^\s*(?:[-*+]\s+|\d+[.)]\s+)?(?:!\[\[([^\]\|#]+)(?:[#\|][^\]]*)?\]\]|!\[[^\]]*\]\(([^)\s]+)\))\s*$"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
        let text = line as NSString
        guard let match = regex.firstMatch(in: line, range: NSRange(location: 0, length: text.length)) else { return nil }
        let range = match.range(at: 1).location != NSNotFound ? match.range(at: 1) : match.range(at: 2)
        let raw = text.substring(with: range).trimmingCharacters(in: .whitespaces)
        let target = raw.removingPercentEncoding ?? raw
        let ext = (target as NSString).pathExtension.lowercased()
        guard pictureExtensions.contains(ext), !target.contains("://") else { return nil }
        return target
    }

    /// The picture files a note shows inline.
    static let pictureExtensions: Set<String> = ["png", "jpg", "jpeg", "gif", "webp", "heic"]

    static func multipart(_ data: Data, filename: String, mimeType: String, boundary: String) -> Data {
        let safeName = filename.replacingOccurrences(of: "\"", with: "-").replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\n", with: "")
        var body = Data("--\(boundary)\r\n".utf8)
        body.append(Data("Content-Disposition: form-data; name=\"file\"; filename=\"\(safeName)\"\r\n".utf8))
        body.append(Data("Content-Type: \(mimeType)\r\n\r\n".utf8))
        body.append(data)
        body.append(Data("\r\n--\(boundary)--\r\n".utf8))
        return body
    }
}

public extension JarvisNotesClient {
    func attachments(note: String) async throws -> [VaultNoteAttachment] {
        struct List: Decodable { let attachments: [VaultNoteAttachment] }
        guard JarvisNotesLogic.validNotePath(note) else { throw JarvisNotesClientError.invalidRequest }
        let response = try await attachmentRequest(method: .get, path: ["notes", "attachments"], note: note)
        guard response.statusCode == 200 else { throw Self.attachmentFailure(response) }
        guard let list = try? JSONDecoder().decode(List.self, from: response.body) else {
            throw JarvisNotesClientError.invalidResponse
        }
        return list.attachments
    }

    /// Stores one image or PDF next to the note. Safe to send again: the same bytes answer with the stored file.
    func uploadAttachment(note: String, data: Data, filename: String, mimeType: String) async throws -> VaultNoteAttachmentUpload {
        guard JarvisNotesLogic.validNotePath(note), !data.isEmpty else { throw JarvisNotesClientError.invalidRequest }
        guard data.count <= JarvisNoteAttachmentRules.maximumUploadBytes else {
            throw JarvisNoteAttachmentError.refused("The file is larger than the 5 MB limit for attachments.")
        }
        let boundary = "jarvis-" + UUID().uuidString
        let body = JarvisNoteAttachmentRules.multipart(data, filename: filename, mimeType: mimeType, boundary: boundary)
        let response: HTTPResponse
        do {
            response = try await attachmentRequest(
                method: .post, path: ["notes", "attachments"], note: note, body: body,
                contentType: "multipart/form-data; boundary=\(boundary)"
            )
        } catch is CancellationError {
            throw CancellationError()
        } catch JarvisClientError.networkFailure, JarvisClientError.timedOut, JarvisClientError.serviceUnavailable {
            throw JarvisNoteAttachmentError.unknown
        }
        guard response.statusCode == 200 || response.statusCode == 201 else { throw Self.attachmentFailure(response) }
        guard let upload = try? JSONDecoder().decode(VaultNoteAttachmentUpload.self, from: response.body),
              upload.embed.hasPrefix("![[") else {
            throw JarvisNoteAttachmentError.unknown
        }
        return upload
    }

    /// The bytes of an embed, resolved from the note the way the note writes it.
    func attachmentData(note: String, target: String) async throws -> Data {
        guard JarvisNotesLogic.validNotePath(note), !target.isEmpty else { throw JarvisNotesClientError.invalidRequest }
        let response = try await attachmentRequest(
            method: .get, path: ["notes", "attachment"], note: note, extra: [URLQueryItem(name: "target", value: target)]
        )
        guard response.statusCode == 200 else { throw Self.attachmentFailure(response) }
        return response.body
    }

    private func attachmentRequest(
        method: HTTPMethod, path: [String], note: String, extra: [URLQueryItem] = [], body: Data? = nil,
        contentType: String? = nil
    ) async throws -> HTTPResponse {
        try await client.performAuthenticatedRequest(
            method: method, path: path, queryItems: [URLQueryItem(name: "path", value: note)] + extra, body: body,
            contentType: contentType, idempotent: true, additionalSuccessStatuses: [201, 400, 404, 409, 413, 415, 422],
            accept: method == .get && path.last == "attachment" ? "*/*" : "application/json",
            timeout: .seconds(60), limitToConfiguredTimeout: false
        )
    }

    private static func attachmentFailure(_ response: HTTPResponse) -> Error {
        struct Reason: Decodable { let error: String }
        if let reason = try? JSONDecoder().decode(Reason.self, from: response.body), !reason.error.isEmpty {
            return JarvisNoteAttachmentError.refused(reason.error)
        }
        return response.statusCode == 404 ? JarvisNotesClientError.noteNotFound : JarvisNotesClientError.invalidResponse
    }
}

/// Manages Inbox list, fresh detail loading, feedback, and reversible close with exact reviewed-SHA binding.
///
/// Safety invariants:
/// - Closing is only allowed for an open item whose fresh detail was loaded and reviewed; the exact `(id, path, sha)`
///   is captured at tap time and never refetched to authorize a close.
/// - List refreshes, conflicts, and errors invalidate cached details; an expanded item is safely refreshed under a
///   fresh generation token so stale async responses cannot overwrite newer state.
/// - Pending and in-flight closes stay hidden and non-interactive; duplicate close and feedback requests are blocked.
/// - Undo cancels before the close request is sent.
@MainActor @Observable
public final class JarvisProactiveInboxModel {
    public struct PendingClose: Equatable, Sendable {
        public let id: String
        public let path: String
        public let title: String
        public let expectedSha: String
        public let token: UUID
    }

    public typealias ItemsLoader = @Sendable (JarvisInboxScope?) async throws -> [JarvisInboxItem]
    public typealias ClosedItemsLoader = @Sendable (JarvisInboxScope?) async throws -> [JarvisInboxItem]
    /// A loader that also reports the server's `truncated` flag. When given, it replaces the plain loader of its list.
    public typealias PageLoader = @Sendable (JarvisInboxScope?) async throws -> JarvisInboxPage
    public typealias DetailLoader = @Sendable (String) async throws -> JarvisInboxItemDetail
    public typealias ItemCloser = @Sendable (String, String) async throws -> JarvisInboxItemUpdate
    public typealias FeedbackSender = @Sendable (String, JarvisInboxFeedback, String) async throws -> JarvisInboxItemUpdate
    public typealias Sleeper = @Sendable (Duration) async throws -> Void

    public var scope: JarvisInboxScope? = nil {
        didSet {
            guard scope != oldValue else { return }
            listGeneration += 1
            closedGeneration += 1
            closedItems = []
            closedLoaded = false
            closedError = nil
            closedServerTruncated = nil
            openServerTruncated = nil
            isLoadingClosed = false
            expandedID = nil
            items = []
            loaded = false
            isLoadingItems = false
            loadUnavailable = false
            loadError = nil
            invalidateDetails()
        }
    }
    public private(set) var items: [JarvisInboxItem] = []
    public private(set) var loaded = false
    public private(set) var isLoadingItems = false
    public private(set) var loadUnavailable = false
    public private(set) var loadError: String?
    /// Closed notes, read only; the server's `closed` rows for the current scope.
    public private(set) var closedItems: [JarvisInboxItem] = []
    public private(set) var closedLoaded = false
    public private(set) var isLoadingClosed = false
    public private(set) var closedError: String?
    /// The server's `truncated` flag for the last open and the last closed read; `nil` until a read that reports it.
    public private(set) var openServerTruncated: Bool?
    public private(set) var closedServerTruncated: Bool?

    public private(set) var expandedID: String?
    public private(set) var details: [String: JarvisInboxItemDetail] = [:]
    public private(set) var loadingDetailIDs: Set<String> = []
    public private(set) var detailErrors: [String: String] = [:]
    public private(set) var pendingClose: PendingClose?
    public private(set) var inFlightCloseIDs: Set<String> = []
    public private(set) var feedbackInFlightIDs: Set<String> = []
    public private(set) var actionError: String?

    private typealias Read = (items: [JarvisInboxItem], truncated: Bool?)

    @ObservationIgnored private let itemsLoader: @Sendable (JarvisInboxScope?) async throws -> Read
    @ObservationIgnored private let closedItemsLoader: (@Sendable (JarvisInboxScope?) async throws -> Read)?
    @ObservationIgnored private var closedGeneration = 0
    @ObservationIgnored private let detailLoader: DetailLoader
    @ObservationIgnored private let itemCloser: ItemCloser
    @ObservationIgnored private let feedbackSender: FeedbackSender
    @ObservationIgnored private let undoDuration: Duration
    @ObservationIgnored private let sleeper: Sleeper

    @ObservationIgnored private var listGeneration = 0
    @ObservationIgnored private var nextMutationVersion = 0
    @ObservationIgnored private var lastMutationForAll = 0
    @ObservationIgnored private var lastMutationForScope: [JarvisInboxScope: Int] = [:]
    @ObservationIgnored private var detailEpoch = 0
    @ObservationIgnored private var detailGenerationByID: [String: Int] = [:]
    @ObservationIgnored private var pendingCloseScope: JarvisInboxScope?
    @ObservationIgnored private var pendingCloseTask: Task<Void, Never>?
    @ObservationIgnored private var inFlightCloseTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var feedbackInFlightTokens: [String: UUID] = [:]
    @ObservationIgnored private var detailTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var recoveryTasks: [UUID: Task<Void, Never>] = [:]

    private enum ListLoadOutcome {
        case applied
        case superseded
        case failed
    }

    public init(
        undoDuration: Duration = .seconds(5),
        loadItems: @escaping ItemsLoader,
        loadClosedItems: ClosedItemsLoader? = nil,
        loadItemsPage: PageLoader? = nil,
        loadClosedPage: PageLoader? = nil,
        loadDetail: @escaping DetailLoader,
        closeItem: @escaping ItemCloser,
        sendFeedback: @escaping FeedbackSender,
        sleep: @escaping Sleeper = { try await Task.sleep(for: $0) }
    ) {
        self.undoDuration = undoDuration
        if let loadItemsPage {
            itemsLoader = { scope in
                let page = try await loadItemsPage(scope)
                return (page.items, page.truncated)
            }
        } else {
            itemsLoader = { scope in (try await loadItems(scope), nil) }
        }
        if let loadClosedPage {
            closedItemsLoader = { scope in
                let page = try await loadClosedPage(scope)
                return (page.items, page.truncated)
            }
        } else if let loadClosedItems {
            closedItemsLoader = { scope in (try await loadClosedItems(scope), nil) }
        } else {
            closedItemsLoader = nil
        }
        detailLoader = loadDetail
        itemCloser = closeItem
        feedbackSender = sendFeedback
        sleeper = sleep
    }

    public convenience init(
        notesClient: JarvisNotesClient,
        undoDuration: Duration = .seconds(5)
    ) {
        self.init(
            undoDuration: undoDuration,
            loadItems: { scope in try await notesClient.inboxItems(scope: scope) },
            loadItemsPage: { scope in try await notesClient.inboxPage(scope: scope) },
            loadClosedPage: { scope in try await notesClient.inboxPage(scope: scope, includeClosed: true) },
            loadDetail: { id in try await notesClient.inboxItem(id: id) },
            closeItem: { id, expectedSha in try await notesClient.closeInboxItem(id: id, expectedSha: expectedSha) },
            sendFeedback: { id, rating, expectedSha in
                try await notesClient.sendInboxFeedback(id: id, rating: rating, expectedSha: expectedSha)
            }
        )
    }

    public var visibleOpenItems: [JarvisInboxItem] {
        items.filter { item in
            !item.closed
                && pendingClose?.id != item.id
                && !inFlightCloseIDs.contains(item.id)
        }
    }

    /// What Windows searches: title, excerpt and path, any case, within the loaded notes of the chosen status.
    public var searchText = ""

    public var isSearching: Bool { !Self.normalizedQuery(searchText).isEmpty }

    public var searchedOpenItems: [JarvisInboxItem] { search(visibleOpenItems) }

    public var searchedClosedItems: [JarvisInboxItem] { search(closedItems) }

    /// A full page came back, so older notes may exist that a search cannot reach.
    public static let loadedNotesLimit = 200

    /// More open notes exist than were loaded. The server's flag wins; without it a full page is the only sign.
    public var openListMayBeTruncated: Bool { openServerTruncated ?? (items.count >= Self.loadedNotesLimit) }

    /// More notes exist than the combined open-and-closed page held. Open notes come first, so this can be true with
    /// no closed note loaded at all.
    public var closedListMayBeTruncated: Bool { closedServerTruncated ?? (closedItems.count >= Self.loadedNotesLimit) }

    /// Whether to tell the owner the list is cut short. A server-reported cut is always said; a guess from a full
    /// page is said only while searching, where it matters.
    public func showsTruncationNote(closed: Bool) -> Bool {
        let reported = closed ? closedServerTruncated : openServerTruncated
        if let reported { return reported }
        return isSearching && (closed ? closedListMayBeTruncated : openListMayBeTruncated)
    }

    private static func normalizedQuery(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private func search(_ list: [JarvisInboxItem]) -> [JarvisInboxItem] {
        let query = Self.normalizedQuery(searchText)
        guard !query.isEmpty else { return list }
        return list.filter { item in
            [item.title, item.excerpt, item.path].contains { $0.lowercased().contains(query) }
        }
    }

    public func isBusy(_ id: String) -> Bool {
        pendingClose?.id == id
            || inFlightCloseIDs.contains(id)
            || feedbackInFlightIDs.contains(id)
    }

    /// More than one note in the list has this ID, so a write could change the wrong one. Reading stays possible;
    /// rating and closing are refused until the list has one note per ID.
    public func isAmbiguous(_ id: String) -> Bool {
        items.lazy.filter { $0.id == id }.prefix(2).count > 1
    }

    public func canClose(_ item: JarvisInboxItem) -> Bool {
        guard let detail = details[item.id],
              let liveItem = items.first(where: { $0.id == item.id }),
              !isAmbiguous(item.id),
              !loadingDetailIDs.contains(item.id),
              !item.closed,
              !liveItem.closed,
              !detail.closed,
              detail.id == item.id,
              detail.path == item.path,
              liveItem.path == detail.path,
              JarvisInboxItem.validID(detail.id),
              JarvisInboxItem.validSha(detail.sha),
              !isBusy(item.id) else {
            return false
        }
        return true
    }

    public func invalidateDetails() {
        detailEpoch += 1
        for task in detailTasks.values { task.cancel() }
        detailTasks = [:]
        details = [:]
        loadingDetailIDs = []
        detailErrors = [:]
    }

    public func loadItems() async {
        _ = await loadItemsCore()
    }

    /// Reads the closed notes for the current scope. Read only: closed notes can be seen, not changed, so a note closed
    /// on Windows or here can be checked from either device. A scope change while the read runs drops its result.
    public func loadClosedItems() async {
        guard let closedItemsLoader else { return }
        closedGeneration += 1
        let generation = closedGeneration
        let requestedScope = scope
        closedError = nil
        isLoadingClosed = true
        defer { if generation == closedGeneration { isLoadingClosed = false } }
        do {
            let fetched = try await closedItemsLoader(requestedScope)
            guard !Task.isCancelled, generation == closedGeneration, scope == requestedScope else { return }
            closedItems = Self.newestFirst(fetched.items.filter(\.closed))
            closedServerTruncated = fetched.truncated
            closedLoaded = true
        } catch {
            guard !Task.isCancelled, generation == closedGeneration, scope == requestedScope else { return }
            closedError = "Unable to load closed Inbox items right now."
        }
    }

    /// Newest first by creation time, else by the note's date, as on Windows; notes with neither keep the server's order at the end.
    private static func newestFirst(_ items: [JarvisInboxItem]) -> [JarvisInboxItem] {
        func stamp(_ item: JarvisInboxItem) -> TimeInterval {
            if let created = item.createdAt, let date = JarvisInsightsDates.parse(created) { return date.timeIntervalSince1970 }
            guard let day = item.date else { return 0 }
            if let date = JarvisInsightsDates.parse(day) { return date.timeIntervalSince1970 }
            return JarvisInsightsDates.date(fromDayKey: String(day.prefix(10)))?.timeIntervalSince1970 ?? 0
        }
        return items.enumerated().sorted { left, right in
            let l = stamp(left.element), r = stamp(right.element)
            return l == r ? left.offset < right.offset : l > r
        }.map(\.element)
    }

    private func loadItemsCore() async -> ListLoadOutcome {
        listGeneration += 1
        let generation = listGeneration
        let requestedScope = scope
        loadError = nil
        isLoadingItems = true
        invalidateDetails()
        defer {
            if generation == listGeneration {
                isLoadingItems = false
            }
        }

        // Recover an unpopulated scope with at most one fresh list read if a concurrent mutation supersedes attempt 0.
        for attempt in 0..<2 {
            let startMutationVersion = currentMutationVersion(for: requestedScope)
            do {
                let fetched = try await itemsLoader(requestedScope)
                guard !Task.isCancelled, generation == listGeneration, scope == requestedScope else {
                    return .superseded
                }
                if startMutationVersion != currentMutationVersion(for: requestedScope) {
                    if !loaded {
                        if attempt == 0 {
                            continue
                        }
                        loadError = "Unable to load Inbox items right now."
                        return .failed
                    }
                    if generation == listGeneration {
                        isLoadingItems = false
                    }
                    await restoreExpandedDetailIfNeeded()
                    return .superseded
                }
                invalidateDetails()
                items = Self.newestFirst(fetched.items)
                openServerTruncated = fetched.truncated
                loaded = true
                loadUnavailable = false
                if generation == listGeneration {
                    isLoadingItems = false
                }

                if let expanded = expandedID {
                    if visibleOpenItems.contains(where: { $0.id == expanded }) {
                        await fetchDetail(id: expanded, allowMismatchRefresh: false)
                    } else {
                        expandedID = nil
                    }
                }
                return .applied
            } catch JarvisClientError.httpStatus(404) {
                guard !Task.isCancelled, generation == listGeneration, scope == requestedScope else {
                    return .superseded
                }
                invalidateDetails()
                expandedID = nil
                items = []
                loaded = true
                loadUnavailable = true
                return .failed
            } catch {
                guard !Task.isCancelled, generation == listGeneration, scope == requestedScope else {
                    return .superseded
                }
                if startMutationVersion != currentMutationVersion(for: requestedScope) {
                    if !loaded {
                        if attempt == 0 {
                            continue
                        }
                        loadError = "Unable to load Inbox items right now."
                        return .failed
                    }
                    if generation == listGeneration {
                        isLoadingItems = false
                    }
                    await restoreExpandedDetailIfNeeded()
                    return .superseded
                }
                invalidateDetails()
                loadError = "Unable to load Inbox items right now."
                if loaded, let expanded = expandedID {
                    detailErrors[expanded] = "Could not load full Inbox item."
                }
                return .failed
            }
        }
        return .failed
    }

    public func openDetail(for item: JarvisInboxItem) {
        guard !item.closed, !isBusy(item.id) else { return }
        expandedID = item.id
        actionError = nil
        details[item.id] = nil
        detailErrors[item.id] = nil
        detailTasks[item.id]?.cancel()
        let itemID = item.id
        detailTasks[itemID] = Task { [weak self] in
            await self?.fetchDetail(id: itemID)
        }
    }

    public func collapseDetail() {
        expandedID = nil
    }

    public func fetchDetail(id: String) async {
        await fetchDetail(id: id, allowMismatchRefresh: true)
    }

    private func fetchDetail(id: String, allowMismatchRefresh: Bool) async {
        guard JarvisInboxItem.validID(id), !isBusy(id) else { return }
        let epoch = detailEpoch
        let gen = (detailGenerationByID[id] ?? 0) + 1
        detailGenerationByID[id] = gen
        let expectedPath = items.first(where: { $0.id == id })?.path
        details[id] = nil
        detailErrors[id] = nil
        loadingDetailIDs.insert(id)
        defer {
            if epoch == detailEpoch, detailGenerationByID[id] == gen {
                loadingDetailIDs.remove(id)
                detailTasks[id] = nil
            }
        }

        do {
            let fetched = try await detailLoader(id)
            guard !Task.isCancelled, epoch == detailEpoch, detailGenerationByID[id] == gen else { return }
            guard !isBusy(id) else { return }
            guard fetched.id == id, expectedPath == nil || fetched.path == expectedPath else {
                details[id] = nil
                guard allowMismatchRefresh else {
                    detailErrors[id] = "This Inbox item no longer matches the current Inbox list. Try reloading."
                    return
                }
                // Detach from detailTasks before loadItems() so invalidateDetails() does not cancel recovery.
                if epoch == detailEpoch, detailGenerationByID[id] == gen {
                    loadingDetailIDs.remove(id)
                    detailTasks[id] = nil
                }
                let startingScope = scope
                let recoveryID = UUID()
                let task = Task { @MainActor [weak self] in
                    guard let self else { return }
                    defer { self.recoveryTasks[recoveryID] = nil }
                    guard self.scope == startingScope else { return }
                    let outcome = await self.loadItemsCore()
                    guard !Task.isCancelled, self.scope == startingScope else { return }
                    switch outcome {
                    case .superseded:
                        return
                    case .failed:
                        if self.expandedID == id {
                            self.detailErrors[id] = "This Inbox item changed elsewhere. Could not refresh right now."
                        } else {
                            self.actionError = "This Inbox item changed elsewhere. Could not refresh right now."
                        }
                    case .applied:
                        if self.expandedID == id {
                            if self.details[id] != nil {
                                self.detailErrors[id] = "This Inbox item changed elsewhere. Refreshed."
                            } else if self.detailErrors[id] == nil {
                                self.detailErrors[id] = "This Inbox item no longer matches the current Inbox list. Try reloading."
                            }
                        } else {
                            self.actionError = "This Inbox item changed elsewhere. Refreshed."
                        }
                    }
                }
                recoveryTasks[recoveryID] = task
                await task.value
                return
            }
            replaceSummary(fetched.summary)
            if fetched.closed {
                details[id] = nil
                if expandedID == id { expandedID = nil }
                return
            }
            details[id] = fetched
        } catch JarvisNotesClientError.inboxNotFound {
            guard !Task.isCancelled, epoch == detailEpoch, detailGenerationByID[id] == gen else { return }
            details[id] = nil
            detailErrors[id] = "Full Inbox detail is unavailable on this server or the item was removed."
        } catch {
            guard !Task.isCancelled, epoch == detailEpoch, detailGenerationByID[id] == gen else { return }
            details[id] = nil
            detailErrors[id] = "Could not load full Inbox item."
        }
    }

    @discardableResult
    public func sendFeedback(_ rating: JarvisInboxFeedback, for item: JarvisInboxItem) async -> Bool {
        guard let detail = details[item.id],
              let liveItem = items.first(where: { $0.id == item.id }),
              !isAmbiguous(item.id),
              !item.closed,
              !liveItem.closed,
              !detail.closed,
              detail.id == item.id,
              detail.path == item.path,
              liveItem.path == detail.path,
              JarvisInboxItem.validID(detail.id),
              JarvisInboxItem.validSha(detail.sha),
              !isBusy(item.id) else {
            return false
        }

        let startingScope = scope
        let feedbackToken = beginFeedbackMutation(for: detail.id)
        detailErrors[detail.id] = nil
        actionError = nil

        do {
            let update = try await feedbackSender(detail.id, rating, detail.sha)
            endFeedbackMutation(for: detail.id, token: feedbackToken)
            guard update.item.id == detail.id, update.item.path == detail.path else {
                guard scope == startingScope else { return false }
                invalidateDetails()
                let outcome = await loadItemsCore()
                applyConflictOrMismatchMessage(
                    outcome: outcome,
                    itemID: detail.id,
                    refreshedDetailMessage: "This Inbox item changed elsewhere. Refreshed."
                )
                return false
            }
            recordMutation(for: update.item.scope ?? detail.scope)
            replaceSummary(update.item)
            if update.item.closed {
                details[detail.id] = nil
                if expandedID == detail.id { expandedID = nil }
                return true
            }
            guard pendingClose?.id != detail.id,
                  !inFlightCloseIDs.contains(detail.id),
                  items.first(where: { $0.id == detail.id })?.path == update.item.path else {
                return true
            }
            if let updatedDetail = update.detail {
                detailGenerationByID[detail.id, default: 0] += 1
                details[detail.id] = updatedDetail
            } else if let newSha = update.sha {
                detailGenerationByID[detail.id, default: 0] += 1
                details[detail.id] = JarvisInboxItemDetail(
                    summary: update.item,
                    sha: newSha,
                    content: update.content ?? detail.content
                )
            } else {
                details[detail.id] = nil
                if expandedID == detail.id {
                    await fetchDetail(id: detail.id, allowMismatchRefresh: true)
                }
            }
            return true
        } catch JarvisNotesClientError.inboxConflict {
            endFeedbackMutation(for: detail.id, token: feedbackToken)
            details[detail.id] = nil
            detailGenerationByID[detail.id, default: 0] += 1
            guard scope == startingScope else { return false }
            let outcome = await loadItemsCore()
            applyConflictOrMismatchMessage(
                outcome: outcome,
                itemID: detail.id,
                refreshedDetailMessage: "This Inbox item changed elsewhere. Refreshed so you can try again."
            )
            return false
        } catch JarvisNotesClientError.inboxNotFound {
            endFeedbackMutation(for: detail.id, token: feedbackToken)
            details[detail.id] = nil
            detailGenerationByID[detail.id, default: 0] += 1
            if expandedID == detail.id, items.contains(where: { $0.id == detail.id && $0.path == detail.path }) {
                detailErrors[detail.id] = "Feedback is unavailable for this item on this server."
            }
            return false
        } catch {
            endFeedbackMutation(for: detail.id, token: feedbackToken)
            details[detail.id] = nil
            detailGenerationByID[detail.id, default: 0] += 1
            if expandedID == detail.id, items.contains(where: { $0.id == detail.id && $0.path == detail.path }) {
                detailErrors[detail.id] = "Could not save feedback."
            }
            return false
        }
    }

    @discardableResult
    public func stageClose(for item: JarvisInboxItem) -> Bool {
        guard canClose(item), let detail = details[item.id] else { return false }
        actionError = nil
        if let existing = pendingClose {
            promotePendingToInFlight(existing, itemScope: pendingCloseScope)
        }
        details[detail.id] = nil
        detailErrors[detail.id] = nil
        detailGenerationByID[detail.id, default: 0] += 1
        detailTasks[detail.id]?.cancel()
        detailTasks[detail.id] = nil
        if expandedID == detail.id {
            expandedID = nil
        }

        let pending = PendingClose(
            id: detail.id,
            path: detail.path,
            title: detail.title,
            expectedSha: detail.sha,
            token: UUID()
        )
        pendingClose = pending
        pendingCloseScope = detail.scope
        let duration = undoDuration
        let sleep = sleeper
        let token = pending.token
        pendingCloseTask = Task { @MainActor [weak self] in
            do { try await sleep(duration) } catch { return }
            guard !Task.isCancelled else { return }
            self?.commitPendingIfMatching(token: token)
        }
        return true
    }

    public func undoPendingClose() {
        pendingCloseTask?.cancel()
        pendingCloseTask = nil
        pendingClose = nil
        pendingCloseScope = nil
        actionError = nil
    }

    public func flushPendingCloseNow() {
        guard let pending = pendingClose else { return }
        promotePendingToInFlight(pending, itemScope: pendingCloseScope)
    }

    public func settle() async {
        while pendingCloseTask != nil || !inFlightCloseTasks.isEmpty || !detailTasks.isEmpty || !recoveryTasks.isEmpty {
            if let task = pendingCloseTask { await task.value }
            for task in Array(inFlightCloseTasks.values) { await task.value }
            for task in Array(detailTasks.values) { await task.value }
            for task in Array(recoveryTasks.values) { await task.value }
        }
    }

    private func promotePendingToInFlight(_ pending: PendingClose, itemScope: JarvisInboxScope?) {
        let oldTask = pendingCloseTask
        pendingCloseTask = nil
        if pendingClose?.token == pending.token {
            pendingClose = nil
            pendingCloseScope = nil
        }
        oldTask?.cancel()
        guard !inFlightCloseIDs.contains(pending.id) else { return }
        inFlightCloseIDs.insert(pending.id)
        inFlightCloseTasks[pending.id] = Task { @MainActor [weak self] in
            await self?.executeClose(pending, itemScope: itemScope)
        }
    }

    private func commitPendingIfMatching(token: UUID) {
        guard let pending = pendingClose, pending.token == token else { return }
        promotePendingToInFlight(pending, itemScope: pendingCloseScope)
    }

    private func executeClose(_ pending: PendingClose, itemScope: JarvisInboxScope?) async {
        defer {
            inFlightCloseIDs.remove(pending.id)
            inFlightCloseTasks[pending.id] = nil
        }
        let affectsCurrentScope: () -> Bool = { [self] in
            scope == nil || itemScope == nil || scope == itemScope
        }
        do {
            let update = try await itemCloser(pending.id, pending.expectedSha)
            guard update.item.id == pending.id,
                  update.item.closed,
                  JarvisInboxItem.isClosedPath(update.item.path, forLivePath: pending.path) else {
                recordMutation(for: update.item.scope ?? itemScope)
                guard affectsCurrentScope() else { return }
                invalidateDetails()
                let outcome = await loadItemsCore()
                if outcome == .applied {
                    actionError = "This Inbox item changed elsewhere. Refreshed."
                } else if outcome == .failed {
                    actionError = "This Inbox item changed elsewhere. Could not refresh right now."
                }
                return
            }
            recordMutation(for: update.item.scope ?? itemScope)
            replaceSummary(update.item)
            details[pending.id] = nil
        } catch JarvisNotesClientError.inboxConflict {
            guard affectsCurrentScope() else { return }
            invalidateDetails()
            let outcome = await loadItemsCore()
            if outcome == .applied {
                actionError = "This Inbox item changed elsewhere. Refreshed."
            } else if outcome == .failed {
                actionError = "This Inbox item changed elsewhere. Could not refresh right now."
            }
        } catch JarvisNotesClientError.inboxNotFound {
            guard affectsCurrentScope() else { return }
            actionError = "Closing Inbox items is unavailable on this server or the item was already removed."
            _ = await loadItemsCore()
        } catch {
            guard affectsCurrentScope() else { return }
            actionError = "Could not close \"\(pending.title)\"."
            _ = await loadItemsCore()
        }
    }

    private func beginFeedbackMutation(for id: String) -> UUID {
        let token = UUID()
        feedbackInFlightTokens[id] = token
        feedbackInFlightIDs.insert(id)
        return token
    }

    private func endFeedbackMutation(for id: String, token: UUID) {
        guard feedbackInFlightTokens[id] == token else { return }
        feedbackInFlightTokens[id] = nil
        feedbackInFlightIDs.remove(id)
    }

    private func recordMutation(for itemScope: JarvisInboxScope?) {
        nextMutationVersion += 1
        lastMutationForAll = nextMutationVersion
        if let itemScope {
            lastMutationForScope[itemScope] = nextMutationVersion
        } else {
            lastMutationForScope[.work] = nextMutationVersion
            lastMutationForScope[.personal] = nextMutationVersion
        }
    }

    private func currentMutationVersion(for requestedScope: JarvisInboxScope?) -> Int {
        if let requestedScope {
            return lastMutationForScope[requestedScope] ?? 0
        }
        return lastMutationForAll
    }

    private func restoreExpandedDetailIfNeeded() async {
        guard let expanded = expandedID else { return }
        guard visibleOpenItems.contains(where: { $0.id == expanded }) else {
            expandedID = nil
            return
        }
        guard details[expanded] == nil,
              !loadingDetailIDs.contains(expanded),
              !isBusy(expanded) else {
            return
        }
        await fetchDetail(id: expanded, allowMismatchRefresh: false)
    }

    private func applyConflictOrMismatchMessage(
        outcome: ListLoadOutcome,
        itemID: String,
        refreshedDetailMessage: String
    ) {
        switch outcome {
        case .superseded:
            return
        case .failed:
            if expandedID == itemID {
                detailErrors[itemID] = "This Inbox item changed elsewhere. Could not refresh right now."
            } else {
                actionError = "This Inbox item changed elsewhere. Could not refresh right now."
            }
        case .applied:
            if expandedID == itemID {
                if details[itemID] != nil {
                    detailErrors[itemID] = refreshedDetailMessage
                } else if detailErrors[itemID] == nil {
                    detailErrors[itemID] = "This Inbox item changed elsewhere. Could not refresh item details."
                }
            } else {
                actionError = "This Inbox item changed elsewhere. Refreshed."
            }
        }
    }

    private func replaceSummary(_ summary: JarvisInboxItem) {
        if let index = items.firstIndex(where: { $0.id == summary.id }) {
            items[index] = summary
        }
    }
}
